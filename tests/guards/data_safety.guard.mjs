// Mechanism: Data & Isolation — durable append-only compaction archives, bounded shutdown flush, complete verifiable
// streamed backups, priority-ordered rules cap, honest byte-cap Context meter, thread-pinned sends, project-scoped
// drafts/diff comments + New Chat isolation, and no personal literals in shipped code
// incremental SQLite row writes, debounced compact browser_data.json, slim sequence-guarded state refreshes
// (docs/DESIGN_RULES.md DAT-01..08, CTX-01..05), bounded backup hygiene (DAT-09), safe attachment GC (DAT-10) the confined project scaffold (DAT-11), the tidy data folder (DAT-12),
// the vault that is never replaced on its own (DAT-15), and secrets kept out of worker output (DAT-16) and the Diffs tab (DAT-17),
// one server per data folder (DAT-20), the one careful reader of small JSON files (DAT-21), an Undo that costs no file (HST-35), and a secret cleaner that is never off and never
// joins a split key (DAT-23).
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { contractProblems } from "./_contracts.mjs";
import { verdict, blockAfter, matchParen, stripJsComments } from "./_scan.mjs";

// DAT-04 helpers. The retired personal Stop Work default is assembled from parts so no file in this repo carries it.
const LEGACY_PERSONAL_TIME = new RegExp(String.raw`\b${"09"}:${"58"}\b`);
/** Generic / placeholder Windows account names that may appear in docs, tests and examples. */
export const SAFE_USER_NAMES = Object.freeze(["user", "users", "yourname", "your-name", "username", "alice", "bob", "test", "example", "dev", "admin", "name", "me", "default", "public", "all users", "runneradmin"]);
const WIN_USER_PATH = /\b[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([^\\/\s"'`<>|*?:;,)\]]+)/g;
const PLACEHOLDER = /[${}%<>\[\]]|\.\.\./;
const NO_PERSONAL_ROOTS = ["server", "web", "src-tauri/src", "scripts"];

/** DAT-12: server lines that may name a backup file without backupFile(): constants, patterns, and copies kept beside a file outside the data folder's top level. */
const BACKUP_NAME_ALLOWED = [
  ["db_store.mjs", /^export const PRE_V2_BACKUP_NAME = /],
  ["db_migrate.mjs", /^export const DB_QUARANTINE_RE = |findBackupFile\(dataDir, PRE_V2_BACKUP_NAME\)|^import |there is no|is not usable|^const copies = \[findBackupFile\(dataDir, LAST_GOOD_DB_NAME\), findBackupFile\(dataDir, LEGACY_LAST_GOOD_DB_NAME\)\]\.filter\(Boolean\)$/],
  ["state_store.mjs", /^export const LAST_GOOD_SUFFIX = |findBackupFile\(|fs\.copyFileSync\(plannedPath, `\$\{plannedPath\}\.bak`\)/], // planned.md lives in the project folder
  ["storage_hygiene.mjs", /^export const (?:(?:LEGACY_)?LAST_GOOD_DB_NAME|DB_POOL_GRAMMAR|STATE_POOL_GRAMMAR) = |^(?:LEGACY_)?DB_FILENAME, |unmatched\.push/],
  ["extensions.mjs", /n\.endsWith\("\.bak"\)|^const b = `\$\{file\}\.\$\{stamp\(now\)\}\.bak`;/], // another CLI's own config
  ["plugins.mjs", /\.exec\(ent\.name\)|^const backup = `\$\{installDir\}\.bak-/], // swap folder inside plugins-v2/
  ["legacy_import.mjs", /^import \{ LEGACY_LAST_GOOD_DB_NAME \}|^const good = findBackupFile\(legacyDir, LEGACY_LAST_GOOD_DB_NAME\);/], // read from the older app's folder
  ["studio.mjs", /^const bak = `\$\{file\}\.bak`;/], // a project file
];

/**
 * DAT-23: a function that gives its text back as it got it: "(s) => s", "s => s", "((s) => s)", "(s) => String(s ?? \"\")", "(s) => { return s; }",
 * "function (s) { return s; }". A call behind it ("s.trim()") makes it a real one.
 */
const sameAs = (n) => String.raw`(?:#|String\(\s*#(?:\s*\?\?\s*"")?\s*\))`.replaceAll("#", `\\${n}`);
const plainExpr = (n) => String.raw`(?:\(\s*\(\s*${sameAs(n)}\s*\)\s*\)|\(\s*${sameAs(n)}\s*\)|${sameAs(n)})(?=[ \t]*(?:[,;)}\]]|\r?\n(?!\s*(?:\?\.|\?\?|&&|\|\||[.=!?+*/%&|^<>(\[` + "`" + String.raw`-]))|$))`;
const SAME_TEXT = String.raw`(?:\(\s*)*(?:\(?\s*([\w$]+)\s*\)?\s*=>\s*(?:${plainExpr(1)}|\{\s*return\s+${plainExpr(1)}\s*;?\s*\})|function\s*[\w$]*\s*\(\s*([\w$]+)\s*\)\s*\{\s*return\s+${plainExpr(2)}\s*;?\s*\})`;
/** What switches the secret cleaner off in the server, each with what to do instead. */
const SCRUB_OFF = [
  [new RegExp(String.raw`\bscrub\w*\s*(?:=|:|\?\?|\|\|)\s*${SAME_TEXT}`), "a cleaner that does nothing"],
  [/\bscrub\s*=\s*null\b/, "no cleaner as the default"],
  [/\bscrub\w*(?:\s*===\s*["']function["'])?\s*\)?\s*\?\s*[^?:;\n]*\bscrub\w*\(\s*([\w$]+)\s*\)[^:;\n]*:\s*\1(?=\s*(?:[);,]|\n))/, "the plain text when there is no cleaner"],
  [new RegExp(String.raw`\bscrub\w*\?\.\(\s*(?:String\(\s*)?([\w$]+)\b[^;\n]{0,40}?\)\s*(?:\?\?|\|\|)\s*${plainExpr(1)}`), "the plain text when there is no cleaner"],
  [/\bif \(\s*!?scrub\s*(?:\)|\|\||&&)/, "cleaning only when a cleaner was passed"],
  [/\bscrubWorkerText\(\s*(?:[\w$]+\??\.)*scrub\(/, "a second cleaner added by hand"],
];
const SCRUB_STUB = new RegExp(String.raw`\bscrub\s*[:=]\s*${SAME_TEXT}`);

/** DAT-21: every small JSON file of the data folder and the module that opens it through createSafeJson(). A new store is added here. */
const SAFE_JSON_STORES = Object.freeze({
  "server/account_pool.mjs": 2, "server/keystore.mjs": 1, "server/peer_collab.mjs": 2, "server/plugins.mjs": 1, "server/remote_gateway.mjs": 1, "server/royal_sky.mjs": 1,
  "server/scheduler.mjs": 1, "server/storage_hygiene.mjs": 1, "server/ui_memory.mjs": 1, "server/v2_routes.mjs": 1, "server/voice_models.mjs": 1, "server/workflows.mjs": 2,
});

/**
 * DAT-21 (v1.2.0): who still moves a temporary file or folder over the real one by itself, how often and why. Everyone else uses
 * server/atomic_file.mjs. The list only shrinks: one more fails, and one less fails until the number here is lowered too.
 */
const PRIVATE_ATOMIC_WRITERS = Object.freeze({
  "server/appearance.mjs": [1, "the chat background, with its own retry"],
  "server/backgrounds.mjs": [1, "a panel picture"],
  "server/backup_sync.mjs": [4, "exclusive backup files, a restored database and a staging folder"],
  "server/chat_import.mjs": [1, "an imported picture; one that another import just wrote is fine too"],
  "server/db_migrate.mjs": [2, "the database itself, swapped under its own retry"],
  "server/extensions.mjs": [1, "a whole folder"],
  "server/local_image_cli.mjs": [1, "an exclusive picture in the user's folder"],
  "server/media_store.mjs": [1, "a finished media file that was checked first"],
  "server/media_upscale.mjs": [1, "a whole folder"],
  "server/methods.mjs": [1, "files of the user's project"],
  "server/methods_upgrade.mjs": [1, "a file of the user's project"],
  "server/password_vault.mjs": [1, "asynchronous, with a rename the tests replace"],
  "server/plugins.mjs": [1, "a whole folder"],
  "server/proof_capture.mjs": [1, "a checked copy from another drive"],
  "server/scoped_snapshots.mjs": [3, "exclusive blobs, durable manifests and the swap of a restored file"],
  "server/state_store.mjs": [1, "a copied file whose hash was checked"],
  "server/storage_hygiene.mjs": [1, "the checked database copy"],
  "server/telemetry.mjs": [2, "high-rate usage files, with their own retry"],
  "server/voice_models.mjs": [1, "a whole folder"],
});
const TEMP_RENAME = /\brename\w*\(\s*(?:tmp|temp|stag)\w*\s*,/g;

export const guardMeta = {
  id: "data_safety",
  mechanism: "Data & Isolation",
  rules: [
    "data_safety:non-destructive-compaction",
    "data_safety:bounded-shutdown-flush",
    "data_safety:backup-stores-manifest",
    "data_safety:thread-pinned-before-await",
    "data_safety:project-scoped-drafts",
    "data_safety:pill-links-standalone-only",
    "data_safety:no-personal-literals",
    "data_safety:wizard-scaffold-confined",
    "data_safety:rules-priority-cap",
    "data_safety:context-meter-byte-cap",
    "data_safety:fresh-start",
    "data_safety:incremental-sqlite-writes",
    "data_safety:browser-store-debounced",
    "data_safety:compact-state-sequence-guard",
    "data_safety:bounded-backup-hygiene",
    "data_safety:attachment-gc-safe",
    "data_safety:clean-data-layout",
    "data_safety:legacy-data-copied-once", "data_safety:legacy-cleanup-verified",
    "data_safety:vault-never-reset", "data_safety:worker-secrets-masked", "data_safety:diff-secrets-hidden",
    "data_safety:one-server-per-folder", "data_safety:safe-json-stores", "data_safety:undo-keeps-user-files", "data_safety:project-memory",
    "data_safety:scrub-never-off",
  ],
};

/** The runtime OS account name when it is specific enough to be personal (>= 4 chars, not a generic name), else null. */
function personalUserName() {
  let n = "";
  try { n = String(os.userInfo().username || ""); } catch { n = ""; }
  n = n.trim().toLowerCase();
  return n.length >= 4 && !SAFE_USER_NAMES.includes(n) ? n : null;
}

export async function run(ctx) {
  const out = [];

  // DAT-01: setMessages appends the full pre-compaction transcript to the append-only compacted_archives table (JSON
  // mode: t.compactedArchive); no snapshot is ever capped / trimmed / deleted; the route returns every snapshot
  const comp = [];
  const store = ctx.text("server/state_store.mjs") || "";
  const idx = ctx.text("server/index.mjs") || "";
  const dbs = ctx.text("server/db_store.mjs") || "";
  const method = (sig) => { const i = store.indexOf(sig); return i < 0 ? "" : store.slice(i, store.indexOf("\n  }\n", i)); };
  const setMsgs = method("  setMessages(threadId, list, ");
  const archiveFn = method("  archiveMessages(t, prev, summary, at = Date.now()) {");
  if (!/CREATE TABLE IF NOT EXISTS compacted_archives \(\s*id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, compacted_at INTEGER NOT NULL, summary TEXT,\s*message_count INTEGER NOT NULL, payload TEXT NOT NULL/.test(dbs)) comp.push("server/db_store.mjs: must create the append-only compacted_archives (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id, compacted_at, summary, message_count, payload) table");
  if (!/export function appendCompactedArchive\(/.test(dbs) || !/export function readCompactedArchives\(/.test(dbs) || !/export function migrateCompactedArchives\(/.test(dbs)) comp.push("server/db_store.mjs: must export appendCompactedArchive(), readCompactedArchives() and migrateCompactedArchives()");
  if (!/this\.archiveMessages\(t, prev, list\[0\]\)/.test(setMsgs) || !/appendCompactedArchive\(this\.db,/.test(archiveFn) || !/t\.compactedArchive\s*=/.test(archiveFn)) comp.push("server/state_store.mjs: setMessages() must append the pre-compaction transcript via appendCompactedArchive(this.db, …) (JSON mode: t.compactedArchive)");
  for (const [fn, name] of [["defaultDataDir", "ROYALSWARM_DATA_DIR"], ["defaultSwarmStatePath", "CLI_SWARM_STATE"]]) {
    const from = store.indexOf(`export function ${fn}(`); const body = from < 0 ? "" : store.slice(from, store.indexOf("\n}\n", from));
    if (!body.includes(`refuseLiveDefault(env, "${name}")`)) comp.push(`server/state_store.mjs: ${fn}() must refuse the live default under the test runner`);
  }
  if (!/if \(env\.NODE_TEST_CONTEXT\) throw new Error\(/.test(store)) comp.push("server/state_store.mjs: refuseLiveDefault() must throw under NODE_TEST_CONTEXT");
  if (!/readCompactedArchives\(this\.db, threadId\)/.test(store) || !/migrateCompactedArchives\(this\.db, this\.state\)/.test(store)) comp.push("server/state_store.mjs: getCompactedArchive() must read every snapshot from compacted_archives and legacy arrays must migrate on open");
  for (const { rel, text } of ctx.list({}).filter((f) => f.rel.startsWith("server/"))) {
    if (/compactedArchive[^;\n]*\.(?:slice\(\s*-|splice\(|shift\(\))/.test(text)) comp.push(`${rel}: destructive compactedArchive truncation (.slice(-N) / .splice / .shift) is banned — every snapshot is kept`);
    if (/UPDATE\s+compacted_archives\b/i.test(text)) comp.push(`${rel}: compacted_archives is append-only (no UPDATE)`);
    if (/DELETE\s+FROM\s+compacted_archives\b/i.test(text)) {
      const delOk = rel === "server/state_store.mjs"
        && [...text.matchAll(/DELETE\s+FROM\s+compacted_archives\b/gi)].length === 1
        && /deleteThread\(id\) \{[\s\S]{0,900}DELETE FROM compacted_archives WHERE thread_id = \?/.test(text);
      if (!delOk) comp.push(`${rel}: compacted_archives may only be deleted inside StateStore.deleteThread()`);
    }
  }
  if (!/getCompactedArchive\(/.test(store) || !/compacted-archive/.test(idx) || !/store\.getCompactedArchive\(mm\[1\]\)/.test(idx)) comp.push("server/index.mjs: must expose read-only /api/threads/:id/compacted-archive returning every snapshot");
  out.push(verdict("data_safety:non-destructive-compaction", comp));

  // DAT-02: kill_backend calls bounded flush_backend_before_kill() -> POST /api/shutdown
  const shut = [];
  const lib = ctx.rust("src-tauri/src/lib.rs") || "";
  if (!/fn flush_backend_before_kill\(/.test(lib) || !/flush_backend_before_kill\(app\);/.test(lib)) shut.push("src-tauri/src/lib.rs: kill_backend() must call bounded flush_backend_before_kill(app) before taskkill");
  if (!/POST \/api\/shutdown[\s\S]*Content-Type: application\/json/.test(lib) || !/p === "\/api\/shutdown"/.test(idx)) shut.push("server/index.mjs & lib.rs: must pair POST /api/shutdown (with Content-Type: application/json) bounded flush");
  out.push(verdict("data_safety:bounded-shutdown-flush", shut));

  // DAT-03: complete manifest (+ plugins-v2, machine-local secrets excluded), generous ceiling, streamed gzip, surfaced skips
  const bak = [];
  const bsync = ctx.text("server/backup_sync.mjs") || "";
  const panel = ctx.text("web/backup_sync_panel.js") || "";
  const storesDecl = (/export const BACKUP_STORES = Object\.freeze\(\[([\s\S]*?)\]\)/.exec(bsync) || [])[1] || "";
  for (const s2 of ["browser_data.json", "scheduled_tasks.json", "workflows.json", "workflow_runs.json", "rules.md", "mcp_servers.json", "adblock.json", "cli_watcher_state.json", "plugins.json"]) {
    if (!storesDecl.includes(`"${s2}"`)) bak.push(`server/backup_sync.mjs: BACKUP_STORES must register ${s2}`);
  }
  if (/remote_devices\.json|secrets\.key/.test(storesDecl)) bak.push("server/backup_sync.mjs: machine-local secrets (remote_devices.json, secrets.key) must never be in BACKUP_STORES");
  if (!/export const BACKUP_MACHINE_LOCAL = Object\.freeze\(\[[^\]]*"remote_devices\.json"/.test(bsync)) bak.push("server/backup_sync.mjs: BACKUP_MACHINE_LOCAL must document remote_devices.json as never exported");
  if (!/export const BACKUP_PLUGIN_DIR = "plugins-v2";/.test(bsync) || !/pluginFiles: await listPluginFiles\(dir\)/.test(bsync) || !/safePluginRelPath\(p\?\.path\)/.test(bsync)) bak.push("server/backup_sync.mjs: plugins-v2/ files must be backed up and restored through safePluginRelPath()");
  for (const s2 of ["collectBackupExtras", "restoreBackupExtras"]) if (!bsync.includes(s2)) bak.push(`server/backup_sync.mjs: missing ${s2}`);
  const cap = /export const BACKUP_ATT_MAX_BYTES = (\d+) \* 1024 \* 1024;/.exec(bsync);
  if (!cap || Number(cap[1]) < 512) bak.push("server/backup_sync.mjs: BACKUP_ATT_MAX_BYTES must stay a generous >= 512 MiB ceiling (no 25 MB cliff)");
  if (/gzipSync\(/.test(bsync) || !/await pipeline\(Readable\.from\(encodeBundle3\([^\n]*\), zlib\.createGzip\(\), cipher, async \(source\)/.test(bsync)) bak.push("server/backup_sync.mjs: backups must stream through zlib.createGzip() (never a blocking gzipSync)");
  if (!/skippedAttachments: ex\.skippedAttachments,\s*skippedAttachmentCount:/.test(bsync) || !/includedAttachments:/.test(bsync) || !/\.\.\.r\.report/.test(bsync)) bak.push("server/backup_sync.mjs: createEncryptedBackup() must return includedAttachments + skippedAttachments");
  if (!/maxAttachmentBytes: body\?\.maxAttachmentBytes/.test(idx)) bak.push("server/index.mjs: POST /api/backup/export must pass maxAttachmentBytes through");
  // v2.4.3 (DAT-03 extension): machine-local config + hygiene ledger / trash never travel; quarantine reconciled first
  if (!/export const BACKUP_MACHINE_LOCAL = Object\.freeze\(\[[^\]]*MACHINE_LOCAL_FILE\]\)/.test(bsync)) bak.push("server/backup_sync.mjs: BACKUP_MACHINE_LOCAL must list MACHINE_LOCAL_FILE (machine_local.json is never exported or restored)");
  if (!/export const BACKUP_DISPOSABLE = Object\.freeze\(\[HYGIENE_TRASH_DIR, HYGIENE_STATE_FILE, MODELS_CATALOG_CACHE_FILE, CLI_PLUGINS_CACHE_FILE, LOCK_FILE\]\);/.test(bsync)) bak.push("server/backup_sync.mjs: BACKUP_DISPOSABLE must exclude hygiene-trash/, the hygiene ledger, the model catalog cache, the CLI plugin cache and the lock file from portable backups");
  if (!/export const CLI_PLUGINS_CACHE_FILE = "cli_plugins_cache\.json";/.test(bsync) || /BACKUP_STORES = Object\.freeze\(\[[^\]]*cli_plugins_cache/.test(bsync)) bak.push("server/backup_sync.mjs: cli_plugins_cache.json must be listed in BACKUP_DISPOSABLE (never in BACKUP_STORES)");
  // v2.5.0 (MOD-02): the per-machine model catalog cache never travels in a backup
  if (!/export const MODELS_CATALOG_CACHE_FILE = "models_catalog_cache\.json";/.test(bsync) || /BACKUP_STORES = Object\.freeze\(\[[^\]]*models_catalog_cache/.test(bsync)) bak.push("server/backup_sync.mjs: models_catalog_cache.json must be listed in BACKUP_DISPOSABLE (never in BACKUP_STORES)");
  if (!/for \(const name of BACKUP_STORES\) \{\n\s*if \(NEVER_EXPORTED\.has\(name\)\) continue;/.test(bsync) || !/if \(NEVER_EXPORTED\.has\(name\) \|\| typeof extras\.stores\[name\] !== "string"\) continue;/.test(bsync)) bak.push("server/backup_sync.mjs: export and restore must skip every NEVER_EXPORTED (machine-local / disposable) store");
  const ceb = (() => { const i = bsync.indexOf("export async function createEncryptedBackup("); const b = i < 0 ? -1 : bsync.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(bsync, b + 2); })();
  if (!/hygieneLock\.run\("backup-export"/.test(ceb) || !/await reconcileQuarantineForBackup\([\s\S]*writeEncryptedBackup\(/.test(ceb)) bak.push("server/backup_sync.mjs: createEncryptedBackup() must hold the shared hygieneLock and reconcile referenced quarantined attachments BEFORE writing the export");
  if (!/export function exportResultHtml\(/.test(panel) || !/data-bs-export-skipped/.test(panel) || !/show\(exportMsg, exportResultHtml\(/.test(panel)) bak.push("web/backup_sync_panel.js: the export result must render skipped attachments as a visible warning (exportResultHtml)");
  // v2.4.5 (DAT-03 extension): snapshot digests are cached for LISTINGS only; explicit inspect, decrypt and restore
  // always read + SHA-256 the whole file
  const bsyncFn = (sig) => { const i = bsync.indexOf(sig); const b = i < 0 ? -1 : bsync.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(bsync, b + 2); };
  const dec = bsyncFn("export async function decryptBackupFile(");
  if (!/export function inspectEncryptedBackup\(filePath, \{ useCache = false(?:, now = Date\.now\(\))? \} = \{\}\)/.test(bsync)) bak.push("server/backup_sync.mjs: inspectEncryptedBackup() must default useCache to false (explicit inspect always re-hashes)");
  // v2.4.5 (Astra P2): nanosecond BigInt fingerprint, valid-only entries, bounded TTL revalidation, scan-resistant
  // admission, and symlink / reparse-point / realpath-escape rejection before any snapshot is read or cached
  const insp = bsyncFn("export function inspectEncryptedBackup(");
  if (!/fs\.statSync\(fp, \{ bigint: true \}\)/.test(bsync) || !/st\.dev\}:\$\{st\.ino\}:\$\{st\.size\}:\$\{st\.mtimeNs\}:\$\{st\.ctimeNs\}/.test(bsync)) bak.push("server/backup_sync.mjs: the snapshot digest fingerprint must use fs.statSync(p, { bigint: true }) (dev, ino, size, mtimeNs, ctimeNs)");
  if (!/result\.valid && after != null/.test(insp) || !/digestFresh\(hit, now\)/.test(insp) || !/export const DIGEST_CACHE_TTL_MS = \d/.test(bsync)) bak.push("server/backup_sync.mjs: only verified VALID snapshot digests may be cached, and every hit must be younger than DIGEST_CACHE_TTL_MS");
  if (!/if \(victim === undefined\) return false;/.test(bsyncFn("function admitDigest("))) bak.push("server/backup_sync.mjs: a full digest cache must only admit a new entry by evicting an expired one (scan resistance)");
  const lss = bsyncFn("export function listSyncSnapshots(");
  const escAt = lss.indexOf("snapshotEscapes(filePath"); const rdAt = lss.indexOf("inspectEncryptedBackup(filePath");
  if (escAt < 0 || rdAt < 0 || escAt > rdAt || !/lst\.isSymbolicLink\(\) \|\| !lst\.isFile\(\)/.test(bsyncFn("function snapshotEscapes(")) || !/!isInside\(real, root\)/.test(bsyncFn("function snapshotEscapes("))) bak.push("server/backup_sync.mjs: listSyncSnapshots() must reject symlinks / reparse points and realpath escapes (snapshotEscapes) BEFORE reading or caching a snapshot");
  if (/digestCache|useCache/.test(dec) || !/sha256: sha256\(buf\)/.test(dec)) bak.push("server/backup_sync.mjs: decryptBackupFile() (restore) must hash the full file itself and never use the listing digest cache");
  if ((bsync.match(/inspectEncryptedBackup\([^()]*\{ useCache: true \}\)/g) || []).length !== 1 || !/r = inspectEncryptedBackup\(filePath, \{ useCache: true \}\)/.test(bsyncFn("export function listSyncSnapshots("))) bak.push("server/backup_sync.mjs: only listSyncSnapshots() may read cached snapshot digests");
  out.push(verdict("data_safety:backup-stores-manifest", bak));

  // DAT-05: rules cap 32K / workers 12K, project rules first, explicit truncation markers, Settings badge
  const rl = [];
  const ext = ctx.text("server/extensions.mjs") || "";
  const orch = ctx.text("server/orchestrator.mjs") || "";
  const settingsJs = ctx.text("web/settings_modal.js") || "";
  const num = (re, text) => { const m = re.exec(text); return m ? Number(m[1].replace(/_/g, "")) : 0; };
  if (num(/export const RULES_TEXT_CAP = ([\d_]+);/, ext) < 32000) rl.push("server/extensions.mjs: RULES_TEXT_CAP must be >= 32_000");
  if (num(/export const WORKER_RULES_CHARS = ([\d_]+);/, orch) < 12000) rl.push("server/orchestrator.mjs: WORKER_RULES_CHARS must be >= 12_000");
  if (!/export const RULE_SCOPE_PRIORITY = Object\.freeze\(\{ project: 0,/.test(ext)) rl.push("server/extensions.mjs: RULE_SCOPE_PRIORITY must give project rules first priority");
  if (!/rules truncated: \$\{/.test(ext) || !/rulesTruncatedMarker\(lost,/.test(ext)) rl.push("server/extensions.mjs: truncation must append an explicit …[rules truncated: N chars omitted from <file>] marker");
  if (/clipText\(rules\.text, WORKER_RULES_CHARS\)/.test(orch) || !/workerRulesText\(rules, WORKER_RULES_CHARS\)/.test(orch)) rl.push("server/orchestrator.mjs: worker rules must go through workerRulesText() (priority re-fit), never a head slice");
  if (!/omitted: active\.omitted/.test(idx)) rl.push("server/index.mjs: GET /api/rules/global must return the omitted rule files");
  if (!/data-rules-truncated/.test(settingsJs) || !/rulesTruncatedBadgeHtml\(r\.active, esc\)/.test(settingsJs)) rl.push("web/settings_modal.js: Settings must show the rules-truncated badge");
  out.push(verdict("data_safety:rules-priority-cap", rl));

  // CTX-03: the Context meter packs under the active CLI's byte cap and flags byte-cap trims
  const cm = [];
  const meter = ctx.text("server/context_meter.mjs") || "";
  const widget = ctx.text("web/context_widget.js") || "";
  if (!/export function computeThreadContext\(\{[^)]*maxPromptBytes = Infinity/.test(meter) || !/maxBytes = historyMaxBytes\) => packHistory\(all, \{[^}]*maxBytes,/.test(meter) || !/\bbyteTrimmed,/.test(meter)) cm.push("server/context_meter.mjs: computeThreadContext() must pack under maxPromptBytes and report byteTrimmed");
  if (!/maxPromptBytes: cliPromptMaxBytes\(this\.contextRunHint\(thread\)\)/.test(orch)) cm.push("server/orchestrator.mjs: threadContext() must pass the active runner's cliPromptMaxBytes into the meter");
  if (!/data-ctx-bytecap/.test(widget) || !/byteCap && level === "ok" \? "warn"/.test(widget)) cm.push("web/context_widget.js: byte-cap trims must show data-ctx-bytecap and lift the pill to warn");
  out.push(verdict("data_safety:context-meter-byte-cap", cm));

  // CTX-05 (v2.12.0): Fresh Start archives first, refuses while anything runs or waits, and its note is pinned and never shortened
  const fr = contractProblems(ctx, ["FRESH_NOTE_MAX_BYTES", "FRESH_KEEP_MESSAGES", "FRESH_NUDGE_TOKENS", "FRESH_NUDGE_SHARE", "FRESH_NUDGE_STEP_TOKENS"]);
  const fresh = (ok, detail) => { if (!ok) fr.push(detail); };
  const fs0 = stripJsComments(ctx.text("server/fresh_start.mjs") || ""); const meter0 = stripJsComments(meter); const wid0 = stripJsComments(widget); const idx0 = stripJsComments(idx);
  const part = (text, from, to) => { const i = text.indexOf(from); const j = i < 0 ? -1 : text.indexOf(to, i); return j < 0 ? "" : text.slice(i, j); };
  fresh(/list\[0\]\?\.meta\?\.compacted === true && Array\.isArray\(prev\) && prev\.length > 0;/.test(setMsgs), "server/state_store.mjs: a summary must archive whatever it replaces, however long the new list is");
  const gate = setMsgs.indexOf("if (requireArchive && archived() !== before + 1) throw"); const swap = setMsgs.indexOf("this.state.messages[threadId] = list.map(");
  fresh(gate > 0 && swap > gate, "server/state_store.mjs: requireArchive must throw before anything is replaced unless exactly one more snapshot is stored");
  fresh(/beforeCommit = \(\) => \{\s*this\.archiveMessages\([^;]*;\s*if \(archived\(\) !== before \+ 1\) throw/.test(setMsgs) && /this\.save\(\{ beforeCommit \}\)/.test(setMsgs), "server/state_store.mjs: in SQLite the archive row, its count check and the new messages must share one transaction");
  const applyFn = part(fs0, "  function apply(", "\n  }\n"); const needFn = part(fs0, "  const need = (", "\n  };\n"); const blockedFn = part(fs0, "  function blocked(", "\n  }\n"); const draftFn = part(fs0, "  async function draft(", "\n  }\n");
  fresh(/need\(threadId\)[\s\S]*!sameRevision\(revision, revisionOf\(messages\)\)[\s\S]*noteProblem\(note\)[\s\S]*setMessages\([^;]*\{ requireArchive: true \}\)/.test(applyFn) && !/await/.test(applyFn), "server/fresh_start.mjs: apply() must check again, refuse a stale draft and archive first, all in one step");
  fresh(/blocked\(threadId\)/.test(needFn) && /httpError\(409/.test(needFn), "server/fresh_start.mjs: a blocked chat must be answered with 409");
  for (const w of ["endNow()", "isThreadBusy(threadId)", "hasQueued(threadId)", "busyReason(threadId)", "pendingApproval", "hasPendingQuestions(threadId)", "hasPendingPermissions(threadId)"]) fresh(blockedFn.includes(w), `server/fresh_start.mjs: blocked() must check ${w}`);
  fresh(/withPacket\(packet,/.test(draftFn) && /readOnly: true, cwd: dir/.test(draftFn) && !/setMessages|addMessage|resume:/.test(draftFn), "server/fresh_start.mjs: draft() is one fresh read-only run in a temporary folder and writes nothing into the chat");
  fresh(/text: clean\(m\?\.text\)/.test(draftFn) && draftFn.indexOf("clean(m?.text)") < draftFn.indexOf("transcriptFiles(messages)") && /scrub: combineScrub\(\(s\) => orchestrator\.scrub\(s\)\)/.test(idx0), "server/fresh_start.mjs: secrets must leave the chat text before it is written into the temporary folder");
  fresh(/isServerLine\(l\) \? \(forged\+\+, false\)/.test(part(fs0, "export function buildNote(", "\n}\n")) && /\+ built\.forged/.test(draftFn), "server/fresh_start.mjs: only the server may write \"The user said:\" and \"Checked by Royal-Swarm:\" lines");
  fresh(/starts: true/.test(draftFn) && /"wind_down"/.test(fs0) && /updateHold/.test(fs0), "server/fresh_start.mjs: a draft starts no AI run under WIND DOWN or an update hold");
  fresh(/try \{ fs\.rmSync\(dir/.test(ctx.text("server/blind_review.mjs") || "") && /await sweepRuntimeTemp\(\);/.test(idx0), "server/blind_review.mjs: a locked temporary folder must not cost the result, and the next start removes it");
  fresh(/isIdle: \(id\) => !threadIsBusy\(id\)/.test(ctx.text("web/app.js") || "") && /realMessageCount/.test(wid0) && /realMessages\(messages\) <= FRESH_KEEP_MESSAGES/.test(needFn), "web: the offer uses the same busy state and the same message count as the server");
  fresh(/verifiedQuotes\(answer\.quotes, messages\)/.test(draftFn) && /m\?\.role === "user"/.test(fs0) && /t\.includes\(q\)/.test(fs0), "server/fresh_start.mjs: a quote must stand in one of the user's own messages, character for character");
  fresh(/freshStart\.draft\(mm\[1\], \{ signal: gone\.signal \}\)/.test(idx0) && /freshStart\.apply\(mm\[1\],/.test(idx0), "server/index.mjs: both Fresh Start routes must go through fresh_start.mjs");
  fresh(/compactedAt: now, \.\.\.\(freshNote \? \{ freshNote \} : \{\}\)/.test(part(meter0, "export function compactMessages(", "\n}\n")), "server/context_meter.mjs: compactMessages() must carry meta.freshNote along whole");
  fresh(/pinnedFreshNote\(messages\)\.replaceAll\(FRESH_NOTE_END, ""\)/.test(meter0) && /head\.indexOf\(FRESH_NOTE_END, from\)/.test(meter0) && /note\.includes\(FRESH_NOTE_END\)/.test(fs0), "the pinned note must not end early at an end line inside it");
  fresh(/pinnedBytes\(h\)/.test(part(meter0, "export function fitPromptBytes(", "\n}\n")) && /reduce\(\(a, b\) => a \+ b, 0\) \+ noteTokens/.test(meter0), "server/context_meter.mjs: the byte cap must keep the pinned note, and the meter must count it");
  fresh([...stripJsComments(orch).matchAll(/freshNoteLines\(/g)].length === 2, "server/orchestrator.mjs: the Queen prompt and the Direct prompt must both pin the Fresh Start note");
  fresh(/!idle \|\| at === null/.test(wid0) && /data-apply>Apply/.test(wid0) && /data-x>Cancel/.test(wid0) && !/HANDOFF\.md/.test(fs0 + wid0), "web/context_widget.js: the nudge shows only in an idle chat of known size, the preview has Apply and Cancel, and no project file is written");
  out.push(verdict("data_safety:fresh-start", fr));

  // CTX-01: sendInner pins origThreadId before awaits and re-checks after dictation & attachments
  const pin = [];
  const app = ctx.text("web/app.js") || "";
  const sIdx = app.indexOf("async function sendInner(");
  const sendBody = sIdx >= 0 ? app.slice(sIdx, app.indexOf("const sentDraft = composer.value;", sIdx)) : "";
  if (!/const origThreadId = S\.threadId;/.test(sendBody)) pin.push("web/app.js: sendInner() must capture origThreadId before any await");
  const checks = [...sendBody.matchAll(/S\.threadId !== origThreadId/g)];
  if (checks.length < 2) pin.push("web/app.js: sendInner() must verify S.threadId === origThreadId after both stopDictate() and waitPendingAttachments()");
  // v2.4.2 (M9): the capability picker is pinned to the thread the message was typed in
  if (!/const sendThreadId = S\.threadId;[\s\S]{0,200}?await api\(`\/api\/threads\/\$\{sendThreadId\}\/message`/.test(app) || !/openCapPicker\(\{ threadId: sendThreadId,/.test(app)) pin.push("web/app.js: sendInner() must pin sendThreadId before posting and open the capability picker for THAT thread");
  const rcp = app.indexOf("async function resolveCapPicker(");
  const rcpBody = rcp >= 0 ? blockAfter(app, app.indexOf("{", rcp)) : "";
  if (!/capPickTarget\(p, \{ currentThreadId: S\.threadId/.test(rcpBody) || !/await api\(`\/api\/threads\/\$\{origThreadId\}\/message`/.test(rcpBody) || /\/api\/threads\/\$\{S\.threadId\}/.test(rcpBody)) pin.push("web/app.js: resolveCapPicker() must send only to the pinned origThreadId (capPickTarget), never the focused S.threadId");
  // v2.4.5: a thread switch skipped mid-send is deferred (S.draftOwner) and finished when the send ends, so the sent
  // text never stays in (or is parked over) another thread's draft
  const swBody = (/function switchDraft\(toTid\) \{[\s\S]*?\n\}/.exec(app) || [""])[0];
  if (!/const from = S\.draftOwner \?\? \(S\.threadId \|\| ""\);/.test(swBody) || !/if \(S\.sending\) \{ if \(from !== to && S\.draftOwner == null\) S\.draftOwner = from; return; \}/.test(swBody)) pin.push("web/app.js: switchDraft() must record the box owner (S.draftOwner) when a send is in flight instead of dropping the switch");
  if (!/try \{ await sendInner\(opts\); \} finally \{ S\.sending = false; settleDraftSwitch\(\);/.test(app) || !/finally \{ S\.sending = false; settleDraftSwitch\(\); \}/.test(app)) pin.push("web/app.js: send() and startPlanRun() must finish a deferred draft switch (settleDraftSwitch()) when the send ends");
  if (!/keepComposer: composerOwner\(\) !== sendThreadId/.test(app) || /keepComposer: S\.threadId !== sendThreadId/.test(app)) pin.push("web/app.js: sendInner() must decide keepComposer by the box owner (composerOwner()), not the focused S.threadId");
  // v2.4.5 (Astra P1): a null origin (send from an empty New chat / project) is re-checked too, including after the
  // new thread is created; New Chat / project "+" / import move the box through switchDraft() (enterThreadDraft());
  // the capability picker restores / clears only its own thread; only the owning main send hands the box to a fork
  if (/origThreadId\s*&&\s*S\.threadId !== origThreadId/.test(sendBody)) pin.push("web/app.js: sendInner() must not skip the thread-switch check when origThreadId is null (empty New chat)");
  const createBody = (() => { const i = app.indexOf("if (!S.threadId) {\n      const t = await api(\"/api/threads\"", sIdx); return i < 0 ? "" : app.slice(i, app.indexOf("S.threadId = t.id;", i)); })();
  if (!/if \(S\.threadId !== origThreadId\)/.test(createBody)) pin.push("web/app.js: sendInner() must re-verify S.threadId === origThreadId after creating the new thread, before adopting it");
  for (const sig of ["async function newChatInProject(", "async function openImportedThread(", "$(\"#addThread\").onclick = async () => {"]) {
    const i = app.indexOf(sig); const body = i < 0 ? "" : blockAfter(app, app.indexOf("{", i + sig.length - 1));
    const sw = body.search(/enterThreadDraft\((?:t|th)\.id\);/); const set = body.search(/S\.threadId = (?:t|th)\.id;/);
    if (i < 0 || sw < 0 || set < 0 || sw > set) pin.push(`web/app.js: ${sig.replace(/[({].*$/, "").trim()} must move the chat box through enterThreadDraft() / switchDraft() before setting S.threadId`);
  }
  if (!/function enterThreadDraft\(id\) \{[\s\S]{0,200}?switchDraft\(id\);/.test(app)) pin.push("web/app.js: enterThreadDraft() must call switchDraft()");
  const ccp = app.indexOf("function closeCapPicker(");
  const ccpBody = ccp >= 0 ? blockAfter(app, app.indexOf("{", app.indexOf(") {", ccp))) : "";
  if (!/if \(composerOwner\(\) !== p\.threadId\) \{ restoreCapPickDraft\(p\); return; \}/.test(ccpBody)) pin.push("web/app.js: closeCapPicker({ restore }) must restore only into the picker's own thread (restoreCapPickDraft when another thread owns the box)");
  if (!/const ownsBox = composerOwner\(\) === origThreadId;[\s\S]{0,120}?if \(!ownsBox\) clearCapPickParked\(p\);/.test(rcpBody)) pin.push("web/app.js: resolveCapPicker() must clear the sent text from the picker thread's parked draft when another thread owns the box");
  const oft = app.indexOf("function openForkedThread(");
  const oftBody = oft >= 0 ? blockAfter(app, app.indexOf("{", app.indexOf(") {", oft))) : "";
  if (!/function openForkedThread\(sent, \{ ownerThreadId = null \} = \{\}\)/.test(app) || !/const boxMoves = ownerThreadId != null && S\.sending && composerOwner\(\) === ownerThreadId;/.test(oftBody) || /if \(S\.sending && S\.draftOwner != null\) S\.draftOwner = sent\.threadId/.test(oftBody) || !/openForkedThread\(sent, \{ ownerThreadId: threadId \}\)/.test(app)) pin.push("web/app.js: openForkedThread() may move the chat box to a fork only for the owning main-composer send (ownerThreadId)");
  out.push(verdict("data_safety:thread-pinned-before-await", pin));

  // CTX-02: Plan panel parks drafts per project and diff comments use projectScopedKey
  const scope = [];
  const plan = ctx.text("web/plan_panel.js") || "";
  const bridge = ctx.text("web/v2_ui_bridge.js") || "";
  if (!/parkedDrafts\s*=\s*new Map\(\)/.test(plan)) scope.push("web/plan_panel.js: must park unsaved planned.md drafts per projectId in parkedDrafts");
  if (!/export function projectScopedKey\(/.test(bridge)) scope.push("web/v2_ui_bridge.js: must export projectScopedKey() for diff comment namespacing");
  if (!/getScope:\s*\(\)\s*=>\s*currentProjectId\(\)/.test(app)) scope.push("web/app.js: attachDiffComments() must pass project-scoped getScope");
  // v2.3 New Chat isolation: the open chat's project (currentProjectId()), never the workspace's active project
  const fnBody = (start, end) => { const i = app.indexOf(start); return i < 0 ? null : app.slice(i, app.indexOf(end, i + start.length)); };
  const notesFn = fnBody("async function loadNotes() {", "function renderHandoff(");
  if (notesFn == null || !/currentProjectId\(\)/.test(notesFn) || /activeProjectId|activeProject\(\)/.test(notesFn)) scope.push("web/app.js: loadNotes() must use currentProjectId(), never S.st.activeProjectId (New Chat isolation)");
  const termFn = fnBody("async function startTerminal(kind) {", "\n}\n");
  if (termFn == null || !/currentProjectId\(\)/.test(termFn) || !/noProject:\s*true/.test(termFn) || /activeProjectId|activeProject\(\)/.test(termFn)) scope.push("web/app.js: startTerminal() must use currentProjectId() and send noProject: true for a New Chat (never S.st.activeProjectId)");
  if (!/const linkProjectId = \(\) => currentProjectId\(\)/.test(app)) scope.push("web/app.js: linkProjectId must resolve through currentProjectId()");
  if (/projectId:\s*activeProject\(\)\?\.id/.test(app)) scope.push("web/app.js: thread creation must use currentProjectId(), never activeProject()?.id");
  const openFn = fnBody("function openThread(id) {", "\n}\n");
  if (openFn == null || !/loadNotes\(\)/.test(openFn)) scope.push("web/app.js: openThread() must re-run loadNotes() so another project's notes.md banner clears");
  const termRoute = (() => { const i = idx.indexOf('p === "/api/terminal/start"'); return i < 0 ? "" : idx.slice(i, idx.indexOf("if (m === ", i + 30)); })();
  if (!/noProject/.test(termRoute) || !/searchParams\.has\("projectId"\)/.test(termRoute) || !/homeDir/.test(termRoute)) scope.push("server/index.mjs: POST /api/terminal/start must start an explicit empty projectId / noProject request in homeDir, not the active project");
  // v2.5.2 (CTX-02): voice + standalone chat isolation on the server
  const voiceSrv = stripJsComments(ctx.text("server/voice.mjs") || "");
  const orchClean = stripJsComments(ctx.text("server/orchestrator.mjs") || "");
  const fnBodyAfter = (src, sig) => { const i = src.indexOf(sig); if (i < 0) return ""; const o = src.indexOf(") {", i); return o < 0 ? "" : blockAfter(src, o + 2); };
  if (/\bvoiceThread\s*\(/.test(voiceSrv)) scope.push("server/voice.mjs: voiceThread() fallback must not return (send_to_queen requires an explicit threadId)");
  const sendToQueenFn = fnBodyAfter(voiceSrv, "async function sendToQueen(");
  if (!sendToQueenFn || !/httpError\(400,/.test(sendToQueenFn) || !/httpError\(404,/.test(sendToQueenFn) || /activeProjectId/.test(sendToQueenFn)) scope.push("server/voice.mjs: sendToQueen() must require a valid threadId (400/404) and never read activeProjectId");
  const hiveStatusFn = fnBodyAfter(voiceSrv, "async function hiveStatus(");
  if (!hiveStatusFn || /activeProjectId/.test(hiveStatusFn)) scope.push("server/voice.mjs: hiveStatus() must scope to the open thread, never store.state.activeProjectId");
  const handoffBlock = (() => { const i = idx.indexOf("if (body.handoffNotes === true)"); return i < 0 ? "" : blockAfter(idx, idx.indexOf("{", i)); })();
  if (!handoffBlock || /activeProjectId/.test(handoffBlock)) scope.push("server/index.mjs: handoffNotes must use th.projectId only, never store.state.activeProjectId");
  const projForFn = fnBodyAfter(orchClean, "  projectFor(thread)");
  if (!projForFn || !/if \(!thread\) return null;/.test(projForFn) || /activeProjectId/.test(projForFn)) scope.push("server/orchestrator.mjs: projectFor(null) must return null and never fall back to activeProjectId");
  const runProvFn = fnBodyAfter(orchClean, "  async runProvider(");
  if (!runProvFn || !/if \(!cwd\) throw new Error\(/.test(runProvFn)) scope.push("server/orchestrator.mjs: runProvider() must throw when cwd is empty");
  const launchWFn = fnBodyAfter(orchClean, "  launchWorker(item,");
  const steerWFn = fnBodyAfter(orchClean, "  runSteered(item,");
  if (!/this\.standaloneCwd\(threadId\)/.test(launchWFn) || !/this\.standaloneCwd\(threadId\)/.test(steerWFn)) scope.push("server/orchestrator.mjs: launchWorker() and runSteered() must fall back to this.standaloneCwd(threadId), never undefined/process.cwd()");
  out.push(verdict("data_safety:project-scoped-drafts", scope));

  // CTX-04 (v2.6.2): the project pill links a standalone chat in place and never moves any other chat
  const link = [];
  if (!/function standaloneThread\(\) \{ const th = currentThread\(\); return th && !th\.projectId && !th\.importedFrom \? th : null; \}/.test(app)) link.push("web/app.js: standaloneThread() must be a native chat without a project");
  const items = fnBody("function projMenuItems() {", "\n}\n") || "";
  if (!/const link = standaloneThread\(\);/.test(items) || !/link \? linkThreadToProject\(link\.id, p\)\.catch\(failToast\) : selectProject\(p\.id\)/.test(items)) link.push("web/app.js: projMenuItems() links only a standalone chat, everything else switches through selectProject()");
  if (!/items = projMenuShown = projMenuItems\(\);/.test(app) || !/if \(!m\.hidden\) mirrorTopMenu\(m, items\);/.test(app)) link.push("web/app.js: #projMenu and its mirrored menu must come from the same projMenuItems() list");
  const lt = fnBody("async function linkThreadToProject(", "\n}\n") || "";
  if (!/if \(!own \|\| own\.projectId \|\| own\.importedFrom\) return selectProject\(project\.id\);/.test(lt)) link.push("web/app.js: linkThreadToProject() must never move a chat that already has a project");
  if (/openThread\(|S\.threadId = /.test(lt)) link.push("web/app.js: linkThreadToProject() must keep the open chat open");
  for (const call of ["loadGit()", "loadPlanned()", "loadNotes()", "studioProjectSwitched()", "fileExplorer?.refresh()"]) if (!lt.includes(call)) link.push(`web/app.js: linkThreadToProject() must run ${call}`);
  out.push(verdict("data_safety:pill-links-standalone-only", link));

  // DAT-06: routine SQLite saves write only the changed rows; writeFullState() is reached only through save()
  const inc = [];
  const body = (text, sig, end = "\n  }\n") => { const i = text.indexOf(sig); return i < 0 ? null : text.slice(i, text.indexOf(end, i)); };
  for (const fn of ["appendMessageRow", "updateThreadMetaRow", "upsertWorkerRow", "pruneWorkerRows", "upsertKvKey", "writeRowsIncremental"]) {
    if (!new RegExp(`export function ${fn}\\(`).test(dbs)) inc.push(`server/db_store.mjs: must export ${fn}() for per-row writes`);
  }
  const addMsg = body(store, "  addMessage(threadId, {");
  if (addMsg == null || !/this\.saveRows\(\{ messages: \[\[threadId, msg\.id\]\], threads: \[threadId\] \}\)/.test(addMsg) || /this\.save\(\)/.test(addMsg)) inc.push("server/state_store.mjs: addMessage() must write one message row + one thread row via this.saveRows(...), never a whole-state this.save()");
  const upW = body(store, "  upsertWorker(w, {");
  if (upW == null || !/this\.saveRows\(rows\)/.test(upW) || !/this\.scheduleRows\(rows\)/.test(upW) || /this\.save\(\)|this\.scheduleSave\(\)/.test(upW) || !/pruneWorkers: dropped > 0/.test(upW)) inc.push("server/state_store.mjs: upsertWorker() must write only its row (saveRows / scheduleRows, prune when capped), never a whole-state save");
  const persist = body(store, "  persistDirty() {");
  if (persist == null || !/writeRowsIncremental\(this\.db,/.test(persist)) inc.push("server/state_store.mjs: persistDirty() must write pending rows through writeRowsIncremental(this.db, …)");
  const flushFn = body(store, "  flush() {");
  if (flushFn == null || !/if \(this\.dirtyFull\) this\.save\(\);/.test(flushFn) || !/this\.persistDirty\(\)/.test(flushFn)) inc.push("server/state_store.mjs: flush() must write a due full save AND every pending row synchronously");
  const fullCalls = [...store.matchAll(/writeFullState\((?:this\.db|target),/g)].length;
  const saveFn = body(store, "  save(");
  if (fullCalls !== 1 || saveFn == null || !/writeFullState\((?:this\.db|target),/.test(saveFn)) inc.push("server/state_store.mjs: writeFullState() may only be called from save() (bulk / structural writes)");
  out.push(verdict("data_safety:incremental-sqlite-writes", inc));

  // DAT-07: compact debounced browser_data.json, download progress never hits disk, flush on exit, throttled native events
  const brw = [];
  const bstore = ctx.text("server/browser_store.mjs") || "";
  const bdata = ctx.text("web/browser_data.js") || "";
  const nb = ctx.rust("src-tauri/src/native_browser.rs") || "";
  if (/JSON\.stringify\(data, null, \d\)/.test(bstore) || !/writeFileAtomic\(dataPath, JSON\.stringify\(data\)\)/.test(bstore)) brw.push("server/browser_store.mjs: browser_data.json must be written as compact JSON.stringify(data) (no pretty-print)");
  if (!/saveTimer\.unref\?\.\(\)/.test(bstore) || !/\n    flush,\n/.test(bstore)) brw.push("server/browser_store.mjs: must debounce routine saves with an .unref()'d timer and expose flush()");
  const recH = body(bstore, "    recordHistory(entry, {", "\n    },\n");
  if (recH == null || !/scheduleSave\(\)/.test(recH) || /\bsave\(\)/.test(recH.replace(/scheduleSave\(\)/g, ""))) brw.push("server/browser_store.mjs: recordHistory() must go through the debounced scheduleSave(), never an immediate save()");
  if (!/if \(idx < 0 \|\| \(state !== prevState && DOWNLOAD_PERSIST_STATES\.includes\(state\)\)\) save\(\);/.test(bstore) || /DOWNLOAD_PERSIST_STATES = Object\.freeze\(\[[^\]]*"progress"/.test(bstore)) brw.push("server/browser_store.mjs: recordDownload() must write only new downloads and state changes, never progress ticks");
  const shutRoute = (() => { const i = idx.indexOf('p === "/api/shutdown"'); return i < 0 ? "" : idx.slice(i, idx.indexOf("return send(", i)); })();
  if (!/browserStore\.flush\(\)/.test(shutRoute) || [...idx.matchAll(/browserStore\.flush\(\)/g)].length < 2) brw.push("server/index.mjs: POST /api/shutdown and close() must call browserStore.flush()");
  if (!/if \(!isPrivate && shouldPersistDownload\(row\.state\)\)/.test(bdata) || !/visitCoalescer\.push\(/.test(bdata)) brw.push("web/browser_data.js: must post only shouldPersistDownload() states and coalesce page-load visits");
  const thr = /const DOWNLOAD_PROGRESS_MIN_INTERVAL_MS: u64 = (\d+);/.exec(nb);
  if (!thr || Number(thr[1]) < 100 || Number(thr[1]) > 1000 || !/if !download_progress_due\(last_progress\.get\(\), now\)/.test(nb)) brw.push("src-tauri/src/native_browser.rs: download progress events must be throttled through download_progress_due() (100-1000 ms)");
  // v1.1.10 (B4): deleting needs exactly one clear choice, in the route, in the store and on the page
  for (const [route, fn] of [["history", "deleteHistory"], ["downloads", "deleteDownloads"]]) {
    const calls = idx.match(new RegExp(`browserStore\\.${fn}\\([^\\n]*`, "g")) || [];
    if (calls.length !== 1 || !calls[0].startsWith(`browserStore.${fn}(deleteSelector(url.searchParams, await readBody(req, 16 * 1024)))`)) brw.push(`server/index.mjs: DELETE ${route} must pass its request through deleteSelector(), and a broken body is an error`);
    if (!new RegExp(`\\n    ${fn}\\(which\\) \\{\\n[^}]*removedBy\\(which, `).test(bstore)) brw.push(`server/browser_store.mjs: ${fn}() must choose its rows with removedBy()`);
  }
  const sel = body(bstore, "export function deleteSelector(", "\n}\n") || "";
  if (!/if \(raw !== \(inBody \? true : "1"\)\) throw/.test(sel) || !/!Number\.isFinite\(n\) \|\| n <= 0\) throw/.test(sel) || !/if \(Object\.keys\(picked\)\.length !== 1\) throw/.test(sel)) brw.push("server/browser_store.mjs: deleteSelector() must ask for exactly one of id, a time above 0 or all (?all=1, JSON true)");
  if (!/!== 1 \|\| [^\n]*\) throw httpErr\(/.test(body(bstore, "function removedBy(", "\n}\n") || "")) brw.push("server/browser_store.mjs: removedBy() must refuse an unclear choice as well");
  const clears = bdata.match(/reqDelete\([`"]\/api\/browser-data\/(?:history|downloads)[^)]*\)/g) || [];
  if (clears.length < 3 || clears.some((c) => !/\?(?:all=1|id=|\$\{which\})/.test(c)) || !/const which = sinceMs \? `sinceMs=\$\{sinceMs\}` : "all=1";/.test(bdata)) brw.push("web/browser_data.js: a clear request must say what it clears (all=1, id or a time)");
  // v1.1.11: a change the user asked for is on the disk before it counts, and a refused one is never played back
  if (!/if \(worth\(out\)\) persist\(next\);\s*data = next;/.test(body(bstore, "function commit(make", "\n  }\n") || "") || (bstore.match(/\bcommit\(\(d\) => /g) || []).length !== 9) brw.push("server/browser_store.mjs: all nine explicit changes must go through commit(), which saves a copy first");
  out.push(verdict("data_safety:browser-store-debounced", brw));

  // DAT-08: compact /api/state for the open threads + a monotonic sequence guard in refreshState()
  const cs = [];
  const sref = ctx.text("web/state_refresh.js") || "";
  const refresh = (() => { const i = app.indexOf("async function refreshState() {"); return i < 0 ? "" : app.slice(i, app.indexOf("S.st = st;", i)); })();
  if (!/const reqSeq = stateRefreshSeq\.next\(\);[\s\S]*await api\(compactStateUrl\(openThreadIds\(\)\)\)[\s\S]*if \(!stateRefreshSeq\.accept\(reqSeq\)\) return;/.test(refresh)) cs.push("web/app.js: refreshState() must number its request before the await and drop stale responses (stateRefreshSeq.accept) before applying, requesting compactStateUrl(openThreadIds())");
  if (!/if \(!Number\.isInteger\(seq\) \|\| seq <= applied\) return false;/.test(sref)) cs.push("web/state_refresh.js: accept() must reject any request not newer than the last applied one");
  const rchat = (() => { const i = app.indexOf("function renderChat(force = false) {"); return i < 0 ? "" : app.slice(i, app.indexOf("const thr = currentThread();", i)); })();
  if (!/if \(S\.threadId && !threadMessagesLoaded\(S\.threadId\)\)[^\n]*ensureThreadMessages\(S\.threadId\); return; \}/.test(rchat)) cs.push("web/app.js: renderChat() must never render a partial (compact) thread; load it via ensureThreadMessages()");
  if (!/compact \? store\.compactSnapshot\(\{ threadIds: openIds \}\) : store\.snapshot\(\)/.test(idx)) cs.push("server/index.mjs: GET /api/state must serve store.compactSnapshot() only for ?compact=1 (bare /api/state unchanged)");
  const cSnap = body(store, "  compactSnapshot({");
  if (cSnap == null || !/compactMessageTail\(list\)/.test(cSnap) || !/compactWorkersForState\(this\.state\.workers\)/.test(cSnap) || !/fullThreadIds: \[\.\.\.full\]/.test(cSnap)) cs.push("server/state_store.mjs: compactSnapshot() must keep full lists for the open threads only and slim the rest");
  if (!/loadWorker: \(id\) => api\(`\/api\/workers\/\$\{encodeURIComponent\(id\)\}`\)/.test(app) || !/m === "GET" && \(mm = p\.match\(\/\^\\\/api\\\/workers\\\/\(\[\\w-\]\+\)\$\/\)\)/.test(idx)) cs.push("web/app.js + server/index.mjs: an omitted bee output must load on demand through GET /api/workers/:id (loadWorker)");
  out.push(verdict("data_safety:compact-state-sequence-guard", cs));

  // DAT-09: deny-list before 3 anchored grammars, 2 validated retention pools, writer-side cap, exact-name legacy profile
  const hyg = [];
  const sh = ctx.text("server/storage_hygiene.mjs") || "";
  const bodyOf = (text, sig) => { const i = text.indexOf(sig); if (i < 0) return ""; const b = text.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(text, b + 2); };
  const shFn = (sig) => bodyOf(sh, sig);
  if (!sh) hyg.push("server/storage_hygiene.mjs: the storage hygiene coordinator is missing");
  if (!sh.includes("export const DB_POOL_GRAMMAR = Object.freeze([/^(?:RoyalSwarm|hivemind)\\.db\\.[\\w.-]+\\.bak$/, /^(?:RoyalSwarm|hivemind)\\.db\\.bak-[\\w.-]+$/]);")) hyg.push("server/storage_hygiene.mjs: DB_POOL_GRAMMAR must be exactly the two anchored database backup grammars (new and old name)");
  if (!sh.includes("export const STATE_POOL_GRAMMAR = Object.freeze([/^state\\.backup\\.[\\w.-]+\\.json$/, /^state\\.json\\.bak[\\w.-]*$/]);")) hyg.push("server/storage_hygiene.mjs: STATE_POOL_GRAMMAR must be exactly the two anchored state backup grammars");
  const denyExact = (/export const BACKUP_DENY_EXACT = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(sh) || [])[1] || "";
  const denied = new Set(denyExact.split(",").map((x) => x.trim())); // whole entries: LEGACY_DB_FILENAME must never stand in for DB_FILENAME
  for (const d of ["DB_FILENAME", "LEGACY_DB_FILENAME"].flatMap((n) => [n, `\`\${${n}}-wal\``, `\`\${${n}}-shm\``, `\`\${${n}}-journal\``]).concat("LAST_GOOD_DB_NAME", "LEGACY_LAST_GOOD_DB_NAME", '"state.json"', '"v2_migrated.marker"')) if (!denied.has(d)) hyg.push(`server/storage_hygiene.mjs: BACKUP_DENY_EXACT must protect ${d.replace(/["`]/g, "")}`);
  const denyPat = (/export const BACKUP_DENY_PATTERNS = Object\.freeze\(\[([^\n]*)\]\);/.exec(sh) || [])[1] || "";
  for (const d of ["pre-v2-backup", "\\.corrupt", "\\.repair", "\\.superseded", "restore-staged", "\\.hmdbackup"]) if (!denyPat.includes(d)) hyg.push(`server/storage_hygiene.mjs: BACKUP_DENY_PATTERNS must protect ${d.replace(/\\/g, "")}`);
  if (!/if \(isDeniedBackupName\(n\)\) return null;\s*if \(DB_POOL_GRAMMAR\.some/.test(shFn("export function classifyBackupName("))) hyg.push("server/storage_hygiene.mjs: classifyBackupName() must run the deny-list BEFORE any grammar");
  const ab = shFn("export async function analyzeBackups(");
  if (!/\/\/ 1\) deny-list FIRST[^\n]*\n\s*if \(isDeniedBackupName\(name\)\)/.test(ab) || ab.indexOf("isDeniedBackupName(name)") > ab.indexOf("const pool = classifyBackupName(name)") || /recursive:\s*true/.test(ab) || !/st\.isSymbolicLink\(\)/.test(ab) || !/realInside\(path\.join\(dataDir, name\), dataDir\)/.test(ab)) hyg.push("server/storage_hygiene.mjs: analyzeBackups() must deny-list first, stay non-recursive, skip symlinks and keep realpath inside <dataDir>");
  if (!/export const BACKUP_KEEP_YOUNGER_MS = 14 \* DAY;/.test(sh) || !/export const BACKUP_KEEP_MIN_VALID = 3;/.test(sh) || !/for \(const pool of \["db", "state"\]\)/.test(ab) || !/if \(u\.valid\) \{ validCount\+\+; keep\.add\(u\.name\)/.test(ab) || !/const rankOf = \(st\) => Math\.max\(Number\(st\?\.birthtimeMs\) \|\| 0, Number\(st\?\.mtimeMs\) \|\| 0\);/.test(sh)) hyg.push("server/storage_hygiene.mjs: two independent pools must keep < 14 days PLUS the 3 newest VALIDATED copies ranked by max(birthtime, mtime)");
  if (!/new DatabaseSync\(fp, \{ readOnly: true \}\);[\s\S]{0,80}quickCheck\(db\);/.test(shFn("export function validateDbBackup(")) || !/JSON\.parse\(/.test(shFn("export async function validateStateBackup("))) hyg.push("server/storage_hygiene.mjs: DB copies must pass a read-only quick_check and JSON copies must parse before they count as kept");
  if (!/const sidecars = SIDECARS\.map/.test(ab) || !/for \(const name of \[unit\.name, \.\.\.\(unit\.sidecars \|\| \[\]\)\]\)/.test(sh)) hyg.push("server/storage_hygiene.mjs: -wal / -shm sidecars must be pruned with their backup as one unit");
  if (!/if \(!force && !readHygieneState\(dataDir\)\.autoCleanBackups\) return/.test(shFn("export async function enforceBackupRetention(")) || !/autoCleanBackups: false,/.test(sh)) hyg.push("server/storage_hygiene.mjs: enforceBackupRetention() must honour the initial manual Preview -> Clean gate (autoCleanBackups defaults false)");
  if (!/enforceBackupRetention\(this\.dataDir\)/.test(store) || [...bsync.matchAll(/enforceBackupRetention\(dataDir/g)].length < 2) hyg.push("server/state_store.mjs + server/backup_sync.mjs: Royal-Swarm's own backup writers must call enforceBackupRetention() (writer-side cap)");
  if (!/VACUUM INTO/.test(shFn("export async function refreshLastGoodDb(")) || !/if \(!validateDbBackup\(tmp\)\)/.test(sh) || !/await fsp\.rename\(tmp, dest\);/.test(sh)) hyg.push("server/storage_hygiene.mjs: the weekly last-good refresh must VACUUM INTO a temp file, quick_check it and rename atomically");
  const legacyFn = shFn("async function quarantineLegacyProfile(");
  if (!/export const LEGACY_BROWSER_PROFILE_DIR = "browser-profile";/.test(sh) || !/name !== "browser-profile"/.test(legacyFn) || /startsWith\(\s*["'`]browser-profile|startsWith\(LEGACY_BROWSER_PROFILE_DIR/.test(sh) || !/cats\.includes\("legacy_browser_profile"\) && body\?\.confirm !== true/.test(sh)) hyg.push("server/storage_hygiene.mjs: legacy browser-profile/ retirement must be manual-only, confirmed and use exact name equality (never startsWith, browser-profile-native/ is untouchable)");
  if (!/timer\.unref\?\.\(\);/.test(shFn("function startSchedule(")) || !/hygiene\.stop\(\); \/\/ v2\.4\.3: storage hygiene never runs on shutdown/.test(idx) || !/export const hygieneLock = createHygieneLock\(\);/.test(sh) || !/import \{ hygieneLock,/.test(bsync)) hyg.push("server/storage_hygiene.mjs + server/index.mjs: one .unref()'d weekly timer, stopped on shutdown, sharing ONE hygieneLock with backup_sync.mjs");
  out.push(verdict("data_safety:bounded-backup-hygiene", hyg));

  // DAT-10: boot-health gate, fail-closed raw compacted_archives scan, >50% tripwire, 30-day self-healing quarantine,
  // no client-supplied deletion paths
  const gc = [];
  const raw = shFn("export async function scanCompactedArchivesRaw(");
  if (/readCompactedArchives/.test(stripJsComments(sh)) || !/SELECT id, payload FROM compacted_archives/.test(raw) || !/try \{ parsed = JSON\.parse\(String\(r\.payload\)\); \} catch \{ throw new Error/.test(raw)) gc.push("server/storage_hygiene.mjs: compacted_archives must be scanned RAW (strict JSON.parse, throw on a malformed row) and never through readCompactedArchives()");
  const refsFn = shFn("export async function collectAttachmentRefs(");
  if (!/await scanCompactedArchivesRaw\(db, refs, tick\)/.test(refsFn) || !/store\?\.state/.test(refsFn) || !/"messages"[\s\S]*"threads"[\s\S]*"workers"/.test(refsFn) || !/SELECT key, value FROM kv/.test(refsFn) || /catch \{\s*\/\*[^*]*\*\/\s*\}\s*\n\s*return refs/.test(refsFn)) gc.push("server/storage_hygiene.mjs: collectAttachmentRefs() must union in-memory state, messages / threads / workers / kv payloads and the raw archives, failing closed");
  if (!/export const ORPHAN_TRIPWIRE_RATIO = 0\.5;/.test(sh) || !/export const ORPHAN_TRIPWIRE_MIN_FILES = 20;/.test(sh) || !/inv\.ownedCount >= ORPHAN_TRIPWIRE_MIN_FILES && inv\.orphanCount \/ inv\.ownedCount > ORPHAN_TRIPWIRE_RATIO/.test(sh)) gc.push("server/storage_hygiene.mjs: an automatic sweep must abort when > 50% of >= 20 attachments look orphaned");
  const qa = shFn("async function quarantineAttachments(");
  if (!/export const QUARANTINE_TTL_MS = 30 \* DAY;/.test(sh) || !/export const ATTACHMENT_MIN_AGE_MS = 7 \* DAY;/.test(sh) || !/await fsp\.rename\(fp, path\.join\(runDir, name\)\)/.test(qa) || /fsp\.(?:unlink|rm)\(/.test(qa) || !/if \(refs\.has\(name\)\)/.test(qa)) gc.push("server/storage_hygiene.mjs: attachment GC must move (never unlink) only unreferenced owned files >= 7 days old into the 30-day quarantine");
  if (!/if \(refs\.has\(q\.name\)\)/.test(shFn("async function purgeQuarantine(")) || !/refs = await collectRefs\(\)/.test(shFn("async function purgeQuarantine("))) gc.push("server/storage_hygiene.mjs: emptying the quarantine must re-check references per file right before the final unlink");
  if (!/if \(store && \(!prov \|\| prov\.gcAllowed !== true\)\)/.test(sh) || !/this\.bootProvenance = bootProvenanceOf\(loaded\.status/.test(store) || store.indexOf("this.bootProvenance = bootProvenanceOf(") > store.indexOf("const repaired = repairStateShape(this.state);")) gc.push("server/state_store.mjs + storage_hygiene.mjs: boot provenance must be captured before repairs and gate attachment GC");
  if (!/await hygiene\.healAttachment\(am\[1\]\)/.test(idx) || !/setState\(\{ autoCleanAttachments: false, notice:/.test(shFn("async function healAttachment("))) gc.push("server/index.mjs: GET /api/attachments must self-heal from the quarantine and latch automatic attachment GC off");
  if (!/hygiene\.clean\(\{ planId: body\?\.planId, categories: body\?\.categories, action: body\?\.action, confirm: body\?\.confirm === true \}\)/.test(idx) || !/const plan = plans\.get\(/.test(sh) || !/autoCleanAttachments: false, \/\/ v2\.4\.3: opt-in/.test(sh)) gc.push("server/index.mjs + storage_hygiene.mjs: POST /api/storage/clean accepts only { planId, categories, action, confirm } (never client paths); attachment GC is opt-in");
  if (!/const WIZARD_STAGE_RE = \/\^wiz_stage_/.test(sh) || !/if \(!WIZARD_STAGE_RE\.test\(e\.name\) \|\| !e\.isDirectory\(\) \|\| e\.isSymbolicLink\(\)\) continue;/.test(sh) || !/if \(!st\?\.isDirectory\(\) \|\| now - \(Number\(st\.mtimeMs\) \|\| 0\) < STALE_TMP_MS\) continue;/.test(sh)) gc.push("server/storage_hygiene.mjs: only real wiz_stage_* folders older than 24 h may be removed (never a link, never a recent one)");
  if (!/fs\.utimesSync\(full, t, t\)/.test(ctx.text("server/chat_import.mjs") || "")) gc.push("server/chat_import.mjs: a reused content-addressed imp_<hash> attachment must be touched (utimes)");
  for (const { rel, text } of ctx.list({ under: "server", ext: ".mjs" })) {
    if (/\.pipe\(\s*res\b/.test(stripJsComments(text))) gc.push(`${rel}: bare .pipe(res) is banned — use sendFileStream() / stream.pipeline`);
  }
  out.push(verdict("data_safety:attachment-gc-safe", gc));

  // DAT-12 (v2.12.1): every backup goes to backups/, every cache to cache/, and the startup tidy-up never touches live data
  const lay = [];
  const DL = "server/data_layout.mjs";
  const dl = stripJsComments(ctx.text(DL) || "");
  const ix = stripJsComments(idx);
  if (!dl) lay.push(`${DL}: the data folder layout is missing`);
  const rootFiles = (/export const ROOT_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(dl) || [])[1] || "";
  for (const n of ["RoyalSwarm.db", "RoyalSwarm.db-wal", "RoyalSwarm.db-shm", "RoyalSwarm.db-journal", "hivemind.db", "hivemind.db-wal", "hivemind.db-shm", "hivemind.db-journal", "state.json", "v2_migrated.marker", "rules.md", "pc_specs.md", "claude_rate_limits.json", "fable_rate_limits.json", "shell-settings.json", "window_state.json"]) if (!rootFiles.includes(`"${n}"`)) lay.push(`${DL}: ROOT_FILES must keep ${n} where it is`);
  const mig = bodyOf(dl, "export function migrateDataLayout(");
  if (!/for \(const n of names\) \{\s*if \(ROOT_FILES_LOWER\.includes\(n\.toLowerCase\(\)\)\) continue;/.test(mig) || !/const ROOT_FILES_LOWER = Object\.freeze\(ROOT_FILES\.map\(\(n\) => n\.toLowerCase\(\)\)\);/.test(dl) || !/fs\.lstatSync\(path\.join\(dataDir, n\)\); if \(st\.isFile\(\)\)/.test(mig)) lay.push(`${DL}: migrateDataLayout() must skip ROOT_FILES first and only look at regular files`);
  const all = bodyOf(dl, "function moveAll("); const place = bodyOf(dl, "function placeExclusive(");
  if ((dl.match(/unlinkSync\(|rmSync\(|\brm\(|unlink\(/g) || []).length !== 3 || (all.match(/unlinkSync\(/g) || []).length !== 2 || !/if \(!OWNED_TMP_RE\.test\(n\)\) continue;[\s\S]*< STALE_TMP_AGE_MS\) continue;\s*fs\.unlinkSync\(p\);/.test(mig) || !/export const STALE_TMP_AGE_MS = 60 \* 60 \* 1000;/.test(dl)) lay.push(`${DL}: the only delete is a stale write leftover of the app's own files, older than 1 hour`);
  if (!/fs\.linkSync\(from, to\); return; \} catch \(e\) \{ if \(e\?\.code === "EEXIST"\) throw e; \}/.test(place) || !/COPYFILE_EXCL/.test(place) || (dl.match(/\b(?:linkSync|copyFileSync|cpSync|writeFileSync)\(/g) || []).length !== 2) lay.push(`${DL}: every move goes through placeExclusive(), where the system itself refuses an existing target`);
  if ((dl.match(/renameSync\(/g) || []).length !== 2 || !/const assertMovable = \(p\) => patiently\(\(\) => fs\.renameSync\(p, p\)\);/.test(dl) || !/const prev = path\.join\(legacyDir\(\), .\$\{name\}\.prev\.bak.\);\s*const keepAsPrev = \(p\) => patiently\(\(\) => fs\.renameSync\(p, prev\)\);/.test(dl)) lay.push(`${DL}: only the one rolling .prev.bak may ever be replaced`);
  if (!/for \(const \[from\] of pairs\) assertMovable\(from\);/.test(all) || !/of \[\.\.\.pairs\]\.reverse\(\)\) patiently\(\(\) => fs\.unlinkSync\(from\)\)/.test(all) || !/if \(!lstat\(from\)\) placeExclusive\(to, from\); fs\.unlinkSync\(to\);/.test(all)) lay.push(`${DL}: moveAll() moves a database copy and its sidecars together, and puts all of them back when one fails`);
  if (!/st\.isSymbolicLink\(\) \|\| !st\.isDirectory\(\)\) return null;/.test(bodyOf(dl, "function ownFolder(")) || !/const dir = ownFolder\(dataDir, rel\);\s*if \(!dir\) throw/.test(mig) || !/ownFolder\(dataDir, BACKUPS_DIR\) \?\? /.test(bodyOf(dl, "export function backupFile(")) || !/ownFolder\(dataDir, CACHE_DIR\) \?\? /.test(bodyOf(dl, "export function cacheFile("))) lay.push(`${DL}: a target folder that is a link to another place must never be written through`);
  if (!/usageCacheRead: telemetryPaths\?\.usageCache \|\| readableCacheFile\(dataDir, USAGE_CACHE_FILE\)/.test(ix)) lay.push("server/index.mjs: the usage cache must also be read at its old place");
  if (/DatabaseSync|node:sqlite|from "\.\//.test(dl)) lay.push(`${DL}: must not open a database or import other server modules`);
  const migAt = ix.indexOf("migrateDataLayout(dataDir");
  if (migAt < 0 || migAt > ix.indexOf("await applyStagedRestore(dataDir)") || migAt > ix.indexOf("new StateStore({")) lay.push("server/index.mjs: migrateDataLayout(dataDir) must run at startup before the staged restore and the state store open anything");
  const dm = stripJsComments(ctx.text("server/db_migrate.mjs") || "");
  if (!/const quarantinedDbs = \(dataDir\) => listBackupNames\(dataDir, DB_QUARANTINE_RE\);/.test(dm) || !/findBackupFile\(dataDir, LAST_GOOD_DB_NAME\)/.test(dm) || !/findBackupFile\(dataDir, LEGACY_LAST_GOOD_DB_NAME\)/.test(dm)) lay.push("server/db_migrate.mjs: a quarantined database and the last-good copy must be looked up in every backup place");
  for (const { rel, text } of ctx.list({ under: "server", ext: [".mjs"] })) {
    if (rel === DL) continue;
    const allowed = (BACKUP_NAME_ALLOWED.find(([f]) => rel === `server/${f}`) || [])[1];
    for (const raw of stripJsComments(text).split("\n")) {
      const line = raw.trim();
      if (/\.bak\b|state\.backup\.|\.corrupt-\$|LAST_GOOD_(?:SUFFIX|DB_NAME)|PRE_V2_BACKUP_NAME/.test(line) && !/\bbackupFile\(/.test(line) && !allowed?.test(line)) lay.push(`${rel}: a backup must be written through backupFile() of ${DL} (${line.slice(0, 80)})`);
      if (/path\.join\((?:[^()\n]|\([^()\n]*\))*(?:MODELS_CACHE_FILE|CLI_PLUGINS_CACHE_FILE|LIVE_SYNC_INDEX_FILE|CLI_WATCHER_STATE_FILE|HYGIENE_STATE_FILE|USAGE_CACHE_FILE)\)/.test(line)) lay.push(`${rel}: a cache path must come from cacheFile() / readableCacheFile() of ${DL}`);
    }
  }
  out.push(verdict("data_safety:clean-data-layout", lay));

  // DAT-13 (v1.0.0): the older app's folder is only read, once, before anything else opens the new one
  const li = []; const LI = "server/legacy_import.mjs"; const legacySrc = stripJsComments(ctx.text(LI) || "");
  if (!/export const SKIPPED_FOLDERS = Object\.freeze\(\["worktrees", /.test(legacySrc)) li.push(`${LI}: worktrees/ must never be copied`);
  if (/(?:rename|unlink|rm|rmdir|writeFile|appendFile|truncate|utimes|mkdir|cp|open)(?:Sync)?\([^;\n]*(?:legacyDir|source|f\.from|\bfrom\b|good)\b/.test(legacySrc) || /new DatabaseSync\((?!file\))/.test(legacySrc) || /settleDatabase\((?!file\)|target\))/.test(legacySrc)) li.push(`${LI}: the older folder may only be read or copied from`);
  if (!/has\(IMPORT_MARKER\) \|\| has\(DB_FILENAME\) \|\| has\(LEGACY_DB_FILENAME\)\) return false;/.test(legacySrc) || !/if \(!dataDir \|\| !importDue\(dataDir, legacyDir\)\) return \(dataDir && \(await retryPending\(\{ dataDir, legacyDir, say \}\)\)\) \|\| \{ status: "not_due" \};/.test(legacySrc) || !/files\.filter\(\(x\) => waits\(x\.rel\)\)/.test(legacySrc)) li.push(`${LI}: a marker or a database in the new folder must end it before anything is copied, except the files marker.pending names`);
  if (!/if \(fs\.existsSync\(to\)\) return \{ how: \(await sameFile\(from, st, to\)\) \? "same" : "differs", \.\.\.seen \};/.test(legacySrc) || !/here\.size !== st\.size\) return false;/.test(legacySrc) || !/copyFile\(from, part\);[\s\S]*rename\(part, to\);/.test(legacySrc)) li.push(`${LI}: every file must be complete before it gets its name, and an existing one stays`);
  if (legacySrc.indexOf("PRAGMA quick_check") < 0 || legacySrc.indexOf("await stageDatabase(legacyDir, stage)") < legacySrc.indexOf("Promise.allSettled(") || legacySrc.indexOf("fs.renameSync(db.file") < legacySrc.indexOf("await stageDatabase(legacyDir, stage)")) li.push(`${LI}: the checked database must come last`);
  const liAt = ix.indexOf("await importLegacyData({ dataDir, legacyDir: legacyDataDir");
  if (liAt < 0 || liAt > ix.indexOf("migrateDataLayout(dataDir") || !/legacyDataDir = null,/.test(ix) || (ix.match(/legacyDataDirOf\(\)/g) || []).length !== 1) li.push("server/index.mjs: the copy must run before migrateDataLayout(), and only the program itself may name the older folder");
  if (!/return dataDirOverride\(env\) \? null : /.test(store) || !/if \(oldData && folderInside\(abs, oldData\)\) return/.test(store)) li.push("server/state_store.mjs: a named data folder must switch the copy off, and the older folder must stay a protected one");
  if (!/if data_dir_override\(\)\.is_some\(\) \{\s*return None;/.test(lib) || !/legacy_import_source\(\)\.is_some\(\) && legacy_app_running\(\)/.test(lib) || !/if legacy_import_source\(\)\.is_some\(\) \{ IMPORT_TIMEOUT \} else \{ HEALTH_TIMEOUT \}/.test(lib)) li.push("src-tauri/src/lib.rs: the shell must follow the same rule, ask to close the older app, and wait for the copy");
  if (legacySrc.indexOf("PRAGMA integrity_check") < 0 || legacySrc.indexOf("const { doubt, verified } = proveCopy(") < legacySrc.indexOf("fs.renameSync(db.file")) li.push(`${LI}: the finished copy must be proven`);
  out.push(verdict("data_safety:legacy-data-copied-once", li));

  // DAT-14 (v1.0.0): the older app's folder goes only after that proof, and never its worktrees
  const lc = []; const LC = "server/legacy_cleanup.mjs"; const tidy = stripJsComments(ctx.text(LC) || "");
  const atC = (t) => tidy.indexOf(t);
  if (!/if \(doubt\) return \{ state: "kept", reason: doubt \};\s*return \{ state: pending\.length \? "pending" : "due", source, verifiedFiles \};/.test(legacySrc) || !/if \(links\.length\) return /.test(legacySrc) || !/doubt: verdict === "ok" \? null :/.test(legacySrc)) lc.push(`${LI}: only a proven copy may allow the cleanup`);
  if (!/if \(seen\.how === "differs"\) continue;\s*if \(!proven\(dataDir, legacyDir, rel, seen\)\) return/.test(legacySrc) || !/old\.size === seen\.size && old\.mtimeMs === seen\.mtimeMs && here\.size === seen\.size/.test(legacySrc)) lc.push(`${LI}: only files whose copy has the full size may be on the list`);
  const staged = legacySrc.slice(legacySrc.indexOf("async function stageDatabase("), legacySrc.indexOf("function fullCheck("));
  if (staged.indexOf("const before = databaseSignature(legacyDir);") < 0 || staged.indexOf("const before = databaseSignature(legacyDir);") > staged.indexOf("copyFile(source + s") || !/from: "database", source: before \}/.test(staged) || !/source: db\?\.source/.test(legacySrc)) lc.push(`${LI}: the signature of the old database must be from before its copy`);
  if (!/if \(!isLegacyFolder\(dataDir, legacyDir\)\) return/.test(tidy) || !/path\.basename\(old\) === LEGACY_DATA_FOLDER/.test(tidy)) lc.push(`${LC}: only the folder of the older app may be cleaned`);
  const firstDelete = atC("fs.rmSync(oldDb + s");
  const before = (t) => atC(t) >= 0 && atC(t) < firstDelete;
  if (!before('if (state !== "due" && state !== "running") return { status: "not_due" };') || !before("if (!Array.isArray(verifiedFiles)) return keep(") || !before("databaseSignature(legacyDir) !== source) return keep(") || !before("fs.renameSync(oldDb, oldDb)") || !before('save({ state: "running", source, verifiedFiles })')) lc.push(`${LC}: the marker, the list, an unchanged database, a closed older app and the saved state "running" must come before the first delete`);
  if (/recursive|\brm\(|rimraf/.test(tidy) || (tidy.match(/\brmSync\(/g) || []).length !== 1 || (tidy.match(/\bunlink(?:Sync)?\(/g) || []).length !== 1 || !/if \(!rel \|\| !mayGo\(dataDir, legacyDir, rel, f\)\) continue;\s*try \{ await fs\.promises\.unlink\(path\.join\(legacyDir, rel\)\); \}/.test(tidy)) lc.push(`${LC}: only the old database and files on the verified list may be deleted, one by one`);
  if (!/copy\.size !== f\.size\) return false;/.test(tidy) || !/st\.size !== f\.size \|\| st\.mtimeMs !== f\.mtimeMs\) return false;/.test(tidy) || !/fs\.realpathSync\(path\.dirname\(old\)\)/.test(tidy)) lc.push(`${LC}: original and copy must be looked at again right before the delete`);
  if (!/if \(!top \|\| !NEVER_COPIED\.has\(e\.name\.toLowerCase\(\)\)\) await dropEmptyFolders\(sub, false\);/.test(tidy) || !/if \(!stays\.length\) await fs\.promises\.rmdir\(legacyDir\);/.test(tidy)) lc.push(`${LC}: worktrees/ and the folder itself may only go with a plain rmdir`);
  if (ix.indexOf("cleanUpLegacyData({ dataDir, legacyDir: legacyDataDir") < ix.indexOf("server.listen(port, host")) lc.push("server/index.mjs: the cleanup must wait until the server answers");
  out.push(verdict("data_safety:legacy-cleanup-verified", lc));

  // DAT-11 (v2.7.0): the Guided Project Creator writes only new folders and copies only its own images
  const wz = []; const wiz = stripJsComments(ctx.text("server/project_wizard.mjs") || "");
  const wzFn = (head) => { const i = wiz.indexOf(head); const b = i < 0 ? -1 : wiz.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(wiz, b + 2); };
  const scaffoldFn = wzFn("async function scaffold("); const readFn = wzFn("export function readConfinedImage("); const loadFn = wzFn("function loadApproved("); const targetFn = wzFn("export function validateTargetDir("); const gitFn = wzFn("async function initGit(");
  const at = (s) => scaffoldFn.indexOf(s);
  if (at("checkTarget(") < 0 || at("if (!t.ok) throw") < 0 || at("loadApproved(") < 0 || at("writeTree(") < at("loadApproved(") || at("writeTree(") < at("if (!t.ok) throw")) wz.push("server/project_wizard.mjs: scaffold() must validate the folder and every picture before writeTree()");
  if (!/unsafePathShape\(raw\)/.test(targetFn) || !/path\.parse\(parent\)\.root === parent/.test(targetFn) || (targetFn.match(/blockedFolderReason\(/g) || []).length < 2 || !/realFolderPath\(probe\)/.test(targetFn) || !/entries\.length/.test(targetFn) || !/isSymbolicLink\(\)/.test(targetFn)) wz.push("server/project_wizard.mjs: validateTargetDir() must reject unsafe shapes, roots, blocked folders (typed and real path), links and non-empty folders");
  if (!/segs\.includes\("appdata"\)/.test(wiz) || !/sensitiveFolderReason\(abs, \{ dataDir/.test(wiz)) wz.push("server/project_wizard.mjs: blockedFolderReason() must keep AppData and the shared sensitive-folder check");
  if (!/isSymbolicLink\(\)/.test(readFn) || !/insideReal\(file, r\)/.test(readFn) || !/st\.size > maxBytes/.test(readFn) || !/sniffImage\(buf, e\)/.test(readFn)) wz.push("server/project_wizard.mjs: readConfinedImage() must check links, the real folder, size and magic bytes");
  if (!/ATTACHMENT_NAME_RE\.test\(name\)/.test(loadFn) || !/readConfinedImage\(path\.join\(attDir, name\), \[attDir\]\)/.test(loadFn) || !wiz.includes("export const ATTACHMENT_NAME_RE = /^[a-zA-Z0-9._-]+\\.(png|jpg|jpeg|webp)$/;")) wz.push("server/project_wizard.mjs: approved pictures must be bare names read only from attachments/");
  if (!/fs\.existsSync\(path\.join\(target, "\.git"\)\)/.test(gitFn) || !/core\.hooksPath=/.test(gitFn) || !/user\.email=creator@local/.test(gitFn) || /"push"|--global|"remote"/.test(wiz)) wz.push("server/project_wizard.mjs: git must stay local: own .git first, no hooks, throwaway identity, no push / remote / --global");
  if (/copyFile|\bcpSync|writeFileSync\(f, data\)/.test(wiz) || !/writeFileSync\(f, data, \{ flag: "wx" \}\)/.test(wiz)) wz.push("server/project_wizard.mjs: project files are written from validated bytes with the wx flag, never copied by path");
  if (!/threadId: null, projectId: null, role: "wizard"/.test(wiz) || !/for \(const id of order\) \{[^}]*refuseIfPaused\(\);\s*const r = /.test(wiz) || !/wizardType\(typeId\); refuseIfPaused\(\);/.test(wiz) || !/customPrompt \}\); refuseIfPaused\(\);/.test(wiz) || /runSeat\(|runJobSeat\(/.test(scaffoldFn)) wz.push("server/project_wizard.mjs: AI work starts only from the questions / concept / method calls, and never under END NOW or WIND DOWN");
  // v2.9.0: the Method Architect route is one cancellable click, an approval belongs to its inputs, and no plan is a template
  const arch = stripJsComments(ctx.text("server/method_architect.mjs") || ""); const routes = stripJsComments(ctx.text("server/v2_routes.mjs") || ""); const step = stripJsComments(ctx.text("web/method_step.js") || "");
  const probeFn = wzFn("async function investigateMethod("); const seatOf = wzFn("function methodSeat("); const planFn = wzFn("function contractForScaffold(");
  if (!/^\{\s*refuseIfPaused\(\);/.test(probeFn) || !/signal \}\);\s*if \(r\.cancelled \|\| signal\?\.aborted\) throw/.test(probeFn) || !/\{\s*refuseIfPaused\(\);/.test(seatOf) || !/readOnly: true/.test(seatOf) || /writeTree\(|addProject\(|saveContract\(/.test(probeFn)) wz.push("server/project_wizard.mjs: investigateMethod() must be cancellable, read-only, refused under END NOW / WIND DOWN, and may write nothing");
  if (!/wizard\.investigateMethod\(\{[^}]*signal: gone\.signal \}\)/.test(routes) || (routes.match(/investigateMethod\(/g) || []).length !== 1 || !/\{ signal: ctl\.signal \}/.test(step)) wz.push("server/v2_routes.mjs + web/method_step.js: closing or cancelling step 4 must stop the investigation");
  if ((arch.match(/await put\(askModel,/g) || []).length !== 3 || /child_process|\bfetch\s*\(|node:fs|new RegExp/.test(arch)) wz.push("server/method_architect.mjs: at most three questions (propose, challenge, one repair); it touches no file, program or network and compiles no pattern");
  if (at("contractForScaffold(") < 0 || at("contractForScaffold(") > at("writeTree(") || !/method\.inputHash !== m\.inputHash\) throw/.test(planFn) || !/contractHash !== method\.contractHash\) throw/.test(planFn) || /discoverMethods\(|investigateMethod\(/.test(scaffoldFn)) wz.push("server/project_wizard.mjs: scaffold() must check the approval against the answers, the pictures and the contract before it writes");
  if (at("saveContract(project.id") < at("store.addProject(") || (wiz.match(/saveContract\(/g) || []).length !== 2) wz.push("server/project_wizard.mjs: a contract is saved only for the project that was just created");
  if (/\bconst (?:WAVES|SLICE)\b/.test(wiz) || !/waveZeroItems\(contract\)/.test(wiz) || !/status: "unresolved"/.test(arch) || !/methodId: null, candidates: \[\]/.test(arch)) wz.push("server/project_wizard.mjs + method_architect.mjs: the plan comes from the contract, and an undecided one names no method");
  if (!/insideText\(file, r\)/.test(readFn) || readFn.indexOf("insideText(file, r)") > readFn.indexOf("lstatSync(")) wz.push("server/project_wizard.mjs: readConfinedImage() must judge the path text before any file call (a //host/share path contacts that host)");
  const seatFn = wzFn("async function conceptFromSeat("); const seatRoots = /const roots = \[([^\]]*)\]/.exec(seatFn)?.[1] || "";
  if (!/^stage, .*"antigravity", "brain".*"antigravity-cli", "brain"/.test(seatRoots) || /attDir/.test(seatRoots)) wz.push("server/project_wizard.mjs: a picture named in a reply may only come from the staging folder or Antigravity's brain folders");
  if (!/t\.ok \? projectAt\(t\.path\) : null/.test(wzFn("function checkTarget(")) || at("projectAt(t.path)") < at("initGit(") || at("projectAt(t.path)") > at("store.addProject(") || at("projectAt(t.path)") < 0) wz.push("server/project_wizard.mjs: a folder that already is a project must be refused by checkTarget() and again right before addProject()");
  if (!/generateImage\(\{ optionId, prompt, signal \}\)/.test(wiz) || !/generateImageViaApi\(\{ optionId, prompt, key, signal,/.test(idx)) wz.push("server/project_wizard.mjs + server/index.mjs: Cancel must reach the image API call");
  out.push(verdict("data_safety:wizard-scaffold-confined", wz));

  // DAT-04: shipped code never carries personal defaults, real Windows user folders or the builder's account name
  const personal = [];
  const me = personalUserName();
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mine = me ? new RegExp(String.raw`Users(?:\\{1,2}|/)${esc(me)}(?=[\\/"'\s\`]|$)`, "i") : null;
  const lineOf = (text, i) => text.slice(0, i).split("\n").length;
  for (const { rel, text } of ctx.list({}).filter((f) => NO_PERSONAL_ROOTS.some((r) => f.rel.startsWith(`${r}/`)))) {
    const t = LEGACY_PERSONAL_TIME.exec(text);
    if (t) personal.push(`${rel}:${lineOf(text, t.index)}: retired personal time default literal (use a neutral default such as 17:00)`);
    for (const m of text.matchAll(WIN_USER_PATH)) {
      const name = m[1].toLowerCase();
      if (SAFE_USER_NAMES.includes(name) || PLACEHOLDER.test(name)) continue;
      personal.push(`${rel}:${lineOf(text, m.index)}: hardcoded Windows user folder (use os.homedir() / %USERPROFILE% or a generic placeholder name)`);
    }
    if (mine) { const u = mine.exec(text); if (u) personal.push(`${rel}:${lineOf(text, u.index)}: contains the current OS account's user folder (<runtime-username>)`); }
  }
  // v2.5.0 (DAT-04): the model catalog cache stores ids / labels / timestamps only — never a resolved exePath or a credential
  {
    const mu = stripJsComments(ctx.text("server/model_updater.mjs") || "");
    const i = mu.indexOf("export function saveOverlayCache(");
    const b = i < 0 ? -1 : mu.indexOf(") {\n", i);
    const save = b < 0 ? "" : blockAfter(mu, b + 2);
    if (!save) personal.push("server/model_updater.mjs: saveOverlayCache() not found");
    else if (/exePath|binPath|\.path\b|\benv\b|apiKey|accessToken|credential|homedir/i.test(save)) personal.push("server/model_updater.mjs: models_catalog_cache.json must never store an exePath, env, home folder or credential");
  }
  // v2.5.0 (DAT-04 / PLG-02): cli_plugins_cache.json stores ids / names / versions / tiers / timestamps only
  {
    const cp = stripJsComments(ctx.text("server/cli_plugins.mjs") || "");
    const i = cp.indexOf("export function sanitizeCacheForDisk(");
    const b = i < 0 ? -1 : cp.indexOf(") {\n", i);
    const save = b < 0 ? "" : blockAfter(cp, b + 2);
    if (!save) personal.push("server/cli_plugins.mjs: sanitizeCacheForDisk() not found");
    else if (/exePath|binPath|installPath|\.path\b|\benv\b|apiKey|accessToken|token|credential|homedir/i.test(save)) personal.push("server/cli_plugins.mjs: cli_plugins_cache.json must never store an exePath, path, env, token or credential");
  }
  out.push(verdict("data_safety:no-personal-literals", personal));

  // DAT-15 (v1.1.7): a vault that cannot be read is an error, never an empty vault that the next save writes over it
  {
    const F = "server/password_vault.mjs";
    const pv = stripJsComments(ctx.text(F) || "");
    const part = (head, tail) => { const i = pv.indexOf(head); const j = i < 0 ? -1 : pv.indexOf(tail, i + head.length); return j < 0 ? "" : pv.slice(i, j); };
    const p = [];
    const reads = part("function readVaultFile()", "async function ensureLoaded(");
    if (!/if \(err\?\.code === "ENOENT"\) return null;\s*throw err;/.test(reads) || (reads.match(/return null/g) || []).length !== 1) p.push(`${F}: readVaultFile() may treat only a missing file as "no vault yet"`);
    const loads = part("async function ensureLoaded()", "function inOrder(");
    if (!/catch \(err\) \{\s*throw unreadableErr\(err\);/.test(loads) || /entries = \[\]/.test(loads)) p.push(`${F}: ensureLoaded() must throw when the vault cannot be read, never start with an empty list`);
    if (!/load\.catch\(\(\) => \{ if \(loadPromise === load\) loadPromise = null; \}\)/.test(loads)) p.push(`${F}: a failed load must not be remembered`);
    const opens = part("async unprotect(", "export function createPasswordVault(");
    if (!/if \(!createIfMissing\) throw /.test(part("function getKey(", "async protect(")) || /createIfMissing\s*:(?!\s*false\b)/.test(opens) || !/createDecipheriv\([^;]*\bgetKey\(\{\s*createIfMissing\s*:\s*false\s*\}\)/.test(opens) || (opens.match(/\bgetKey\(/g) || []).length !== 1) p.push(`${F}: reading must never make a new vault key`);
    const change = part("function mutate(", "function toPublicMeta(");
    const wrote = change.indexOf("await writeFileAtomic(vaultPath");
    if (!/structuredClone\(await ensureLoaded\(\)\)/.test(change) || wrote < 0 || change.indexOf("entries = next;") < wrote) p.push(`${F}: mutate() must change a copy and keep it only after it is on disk`);
    const fresh = part("startNewVault() {", "async upsert(");
    const moved = fresh.indexOf("await renameWithRetry(vaultPath, keptAs");
    if (!/if \(readable\) throw /.test(fresh) || moved < 0 || fresh.indexOf("entries = [];") < moved || /unlink|rmSync/.test(fresh)) p.push(`${F}: startNewVault() must refuse a readable vault and move the old file to a backup first`);
    out.push(verdict("data_safety:vault-never-reset", p));
  }

  // DAT-16 (v1.1.7): one list of token shapes for Git saving, reviewers and worker output
  {
    const S = "server/secret_patterns.mjs"; const K = "server/keystore.mjs"; const U = "server/uncommitted_files.mjs";
    const sp = stripJsComments(ctx.text(S) || ""); const ks = stripJsComments(ctx.text(K) || ""); const uf = stripJsComments(ctx.text(U) || "");
    const p = [];
    const shapes = /const SERVICE_TOKENS = \[([\s\S]*?)\n\];/.exec(sp)?.[1] || "";
    for (const [name, text] of [["GitLab", "\\bgl(?:pat|"], ["Slack", "\\bxox["], ["Slack app", "\\bxapp-"], ["npm", "\\bnpm_["], ["Hugging Face", "\\bhf_["]]) if (!shapes.includes(text)) p.push(`${S}: SERVICE_TOKENS lost the ${name} token shape`);
    if (!/SERVICE_TOKENS_ALL = Object\.freeze\(SERVICE_TOKENS\.map\(/.test(sp) || !/export const SECRET_TEXT = \[[\s\S]*?\.\.\.SERVICE_TOKENS,/.test(sp)) p.push(`${S}: SERVICE_TOKENS_ALL and SECRET_TEXT must both come from SERVICE_TOKENS`);
    // Every start of a token is held back in the live stream: the list below, and every GitLab kind the shape knows
    const kinds = /\\bgl\(\?:([a-z|]+)\)-/.exec(shapes)?.[1].split("|") || [];
    const starts = [...(/SERVICE_TOKEN_STARTS = Object\.freeze\(\[([^\]]*)\]\)/.exec(sp)?.[1] || "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const GITLAB = ["pat", "dt", "rt", "rtr", "ptt", "cbt", "soat", "ft", "agent", "oas", "imt", "ffct", "wt", "jsrt", "hcat"];
    for (const k of GITLAB) if (!kinds.includes(k)) p.push(`${S}: SERVICE_TOKENS lost the GitLab token gl${k}-`);
    for (const s of new Set([...[...GITLAB, ...kinds].map((k) => `gl${k}-`), "xoxa-", "xoxb-", "xoxe-", "xoxe.", "xoxp-", "xoxr-", "xoxs-", "xapp-", "npm_", "hf_"])) if (!starts.includes(s)) p.push(`${S}: SERVICE_TOKEN_STARTS must hold back ${s}`);
    if (/^\s*import\b/m.test(sp)) p.push(`${S}: must import nothing (every module may use it)`);
    const at = ks.indexOf("export function scrubWorkerText("); const b = at < 0 ? -1 : ks.indexOf(") {\n", at);
    if (b < 0 || !/for \(const re of SERVICE_TOKENS_ALL\) s = s\.replace\(re, "\[redacted\]"\);/.test(blockAfter(ks, b + 2))) p.push(`${K}: scrubWorkerText() must remove every shape of SERVICE_TOKENS_ALL`);
    // v1.1.10: AWS, Stripe, OpenAI, sign-in tokens, addresses and npm lines; and a private key as a whole, in saved and in live text
    const keyShapes = /const KEY_SHAPES = \[([\s\S]*?)\n\];/.exec(sp)?.[1] || ""; const all = /KEY_SHAPES_ALL = Object\.freeze\(\[([\s\S]*?)\n\]\);/.exec(sp)?.[1] || "";
    for (const [name, text] of [["AWS", "\\b(?:AKIA|ASIA)["], ["Stripe", "\\b[sr]k_live_["], ["OpenAI", "\\bsk-(?="], ["sign-in token (JWT)", "\\beyJ["]]) if (!keyShapes.includes(text)) p.push(`${S}: KEY_SHAPES lost the ${name} shape`);
    for (const [name, text] of [["KEY_SHAPES", "...KEY_SHAPES.map("], ["address with a password", ":\\/\\/["], ["npm line", "_auth(?:Token)?"]]) if (!all.includes(text)) p.push(`${S}: KEY_SHAPES_ALL lost the ${name}`);
    if (!/SERVICE_TOKENS\.map\(\(re\) => withTokenBoundaries\(re\)\)/.test(sp) || !/KEY_SHAPES\.map\(\(re\) => \[withTokenBoundaries\(re\), /.test(all)) p.push(`${S}: a key right behind a colour code or an escaped line end must be found too (withTokenBoundaries)`);
    if (!/export const SECRET_TEXT = \[\s*PRIVATE_KEY, \.\.\.KEY_SHAPES,/.test(sp)) p.push(`${S}: SECRET_TEXT must use KEY_SHAPES`);
    const keyStarts = /KEY_SHAPE_STARTS = Object\.freeze\(\[([^\]]*)\]\)/.exec(sp)?.[1] || "";
    for (const s of ["akia", "asia", "sk_live_", "rk_live_", "eyj", "_auth"]) if (!keyStarts.includes(`"${s}"`)) p.push(`${S}: KEY_SHAPE_STARTS must hold back ${s}`);
    const scrubber = b < 0 ? "" : blockAfter(ks, b + 2);
    if (!/s = maskKeyBlocks\(s\);/.test(scrubber) || !/for \(const \[re, as\] of KEY_SHAPES_ALL\) s = s\.replace\(re, as\);/.test(scrubber)) p.push(`${K}: scrubWorkerText() must take out whole private keys and every shape of KEY_SHAPES_ALL`);
    const live = ks.slice(Math.max(0, ks.indexOf("export function createStreamScrubber(")));
    if (!/const keys = createKeyBlockFilter\(\);/.test(live) || !/pending \+= keys\.push\(String\(chunk\)\);/.test(live) || !/flush\(\) \{\s*pending \+= keys\.end\(\);/.test(live) || !/if \(!keys\.open\) pending \+= keys\.end\(\);/.test(live) || (live.match(/\bpending \+=/g) || []).length !== 3) p.push(`${K}: live text must go through createKeyBlockFilter() before anything else, and an open private key stays in it`);
    if (!/const CRED_PREFIXES = Object\.freeze\(\[[^\]]*\.\.\.KEY_SHAPE_STARTS, \.\.\.SERVICE_TOKEN_STARTS\]\)/.test(ks)) p.push(`${K}: CRED_PREFIXES must hold back the start of every service token and key`);
    if (!/from "\.\/secret_patterns\.mjs"/.test(uf) || /const SECRET_(?:TEXT|NAMES) = /.test(uf)) p.push(`${U}: must use server/secret_patterns.mjs and keep no own list`);
    out.push(verdict("data_safety:worker-secrets-masked", p));
  }

  // DAT-17 (v1.1.7): what the Diffs tab gets never shows the content of a file with a password or key
  {
    const D = "server/diff_parts.mjs"; const C = "server/checkpoints.mjs"; const W = "server/git_worktrees.mjs"; const I = "server/index.mjs";
    const [dp, cp, wt, ix] = [D, C, W, I].map((f) => stripJsComments(ctx.text(f) || ""));
    const p = [];
    if (!/safeParts\(p\.text, checks\)\.skipped\[0\]\?\.why/.test(dp) || !/out \+= why \? `\$\{headOf\(p\.text\)\.trimEnd\(\)\}\\n\$\{HIDDEN_NOTE\[why\]\}\\n` : p\.text;/.test(dp)) p.push(`${D}: maskSecretParts() must put a note in place of the lines of a file with a secret`);
    if (!/const shown = \(text, secrets\) => cap\(secrets \? maskSecretParts\(text, secrets, /.test(cp)) p.push(`${C}: shown() must mask before it cuts`);
    for (const [what, re] of [["diffTrees()", /return shown\(r\.stdout, secrets\);/], ["branchDiff()", /\.\.\.shown\(d\.stdout, secrets\)/], ["uncommittedDiff()", /let text = secrets \? maskSecretParts\(d\.stdout, secrets, /], ["uncommittedDiff() for new files", /untrackedPreview\(root, rel, \{ secrets \}\)/]]) if (!re.test(cp)) p.push(`${C}: ${what} must mask with the caller's secrets`);
    const named = cp.indexOf("if (secrets?.secretName(rel)) return"); const opened = cp.indexOf("fs.", cp.indexOf("export function untrackedPreview("));
    if (named < 0 || opened < named || !/if \(secrets\?\.secretText\(/.test(cp)) p.push(`${C}: untrackedPreview() must check the name before it opens the file, and then the text`);
    if (!/diffTrees\(snap\.cwd, forkPoint, snap\.tree, \{ secrets \}\)/.test(wt)) p.push(`${W}: diff() must pass its secrets on`);
    if (!/const SCREEN_SECRETS = Object\.freeze\(\{ secretName, secretText, isCode: isSourceCode \}\);/.test(ix)) p.push(`${I}: SCREEN_SECRETS must hold all three checks`);
    // Every call, on one line or on many, sent at once or kept in a variable first. A bare name (another name for the function) is refused too.
    const code = ix.replace(/^import\b[^;]*;/gm, "");
    const calls = [...code.matchAll(/\b(?:worktrees\s*\??\.\s*diff|uncommittedDiff|diffTrees|branchDiff)\b(?!\s*:)/g)];
    for (const m of calls) {
      const open = m.index + m[0].length + /^\s*/.exec(code.slice(m.index + m[0].length))[0].length;
      const end = code[open] === "(" ? matchParen(code, open) : -1;
      if (end < 0 || !/[{,]\s*secrets\s*:\s*SCREEN_SECRETS\s*,?\s*\}\s*,?\s*$/.test(code.slice(open + 1, end))) p.push(`${I}: a difference goes to the screen without SCREEN_SECRETS: ${code.slice(m.index, m.index + 100).replace(/\s+/g, " ")}`);
    }
    if (calls.length < 5) p.push(`${I}: the routes of the Diffs tab were not found`);
    if (!/const FILE_START = \/\^diff --\(\?:git\|cc\|combined\) \/gm;/.test(dp) || (dp.match(/fileStarts\((?:s|text)\)/g) || []).length < 2) p.push(`${D}: a file with an open merge conflict (diff --cc, diff --combined) must be a part of its own`);
    const g = ix.indexOf('"/api/git/diff"'); const route = g < 0 ? "" : blockAfter(ix, g);
    const masked = (route.match(/maskSecretParts\(\s*r\.stdout\s*,\s*SCREEN_SECRETS\s*\)/g) || []).length;
    if (!masked || (route.match(/\bstdout\b/g) || []).length !== masked) p.push(`${I}: /api/git/diff must mask what it sends`);
    out.push(verdict("data_safety:diff-secrets-hidden", p));
  }

  // DAT-20 (v1.1.10): the data folder belongs to one server, from before the first read until after the last write
  {
    const L = "server/data_lock.mjs"; const I = "server/index.mjs"; const R = "src-tauri/src/lib.rs";
    const lock = stripJsComments(ctx.text(L) || ""); const rs = ctx.rust(R) || ""; const p = [];
    const start = /export async function startServer\(\{ dataDir = defaultDataDir\(\), lockWaitMs = LOCK_WAIT_MS, \.\.\.options \} = \{\}\) \{\n([\s\S]*?)\n\}\n/.exec(idx)?.[1] || "";
    if (!/^  const dataLock = await acquireDataLock\(dataDir, \{ waitMs: lockWaitMs \}\);\n/.test(start) || !/return await runServer\(\{ \.\.\.options, dataDir, dataLock, undoStart \}\);/.test(start)) p.push(`${I}: startServer() must take the lock of the data folder before anything else`);
    if (!/for \(const step of undoStart\.reverse\(\)\)[^\n]*\n    dataLock\.release\(\);\n    throw namePortError\(e\);/.test(start)) p.push(`${I}: a start that fails must close what it opened, then let go of the folder`);
    if ((idx.match(/\brunServer\(/g) || []).length !== 2 || /export (?:async )?function runServer/.test(idx)) p.push(`${I}: only startServer() may call runServer()`);
    if (!/try \{ await closeAll\(\); \} finally \{ dataLock\.release\(\); \}/.test(idx)) p.push(`${I}: close() must let go of the folder last`);
    if (!/db\.exec\("BEGIN EXCLUSIVE;"\);/.test(lock) || /\b(?:rmSync|unlinkSync|renameSync|rm|unlink)\(/.test(lock) || /process\.pid|process\.kill/.test(lock)) p.push(`${L}: the lock is an open SQLite transaction; no process number, and the file is never removed`);
    if (!/export const EXIT_DATA_BUSY = 75;/.test(lock) || !/export const EXIT_PORT_BUSY = 77;/.test(lock) || !/const EXIT_PORT_BUSY: i32 = 77;/.test(rs)) p.push(`${L}, ${R}: exit code 75 = folder in use, 77 = port taken`);
    if (!/code == Some\(EXIT_PORT_BUSY\) && attempt < BACKEND_STARTS && waited < limit/.test(rs)) p.push(`${R}: only a taken port is worth another start, a few times and inside one time limit`);
    if (!/&& body\.contains\(&format!\("\\"launch\\":\\"\{launch_id\}\\""\)\)/.test(rs) || !/\.env\("ROYALSWARM_LAUNCH_ID", launch_id\)/.test(rs) || !/launchId \? \{ launch: launchId \}/.test(idx)) p.push(`${R}: the shell must take only the server of its own start for ready ("launch")`);
    const ask = body(rs, "fn health_request(", "\n}\n") || "token"; const once = body(rs, "fn start_backend_once(", "\n}\n") || ""; const known = once.indexOf("*g = Some((port, token.clone()))");
    if (/token|launch_id/.test(ask) || !(known > once.indexOf("if health_ok(port, &launch_id) {") && once.indexOf("if health_ok(port, &launch_id) {") > 0) || once.indexOf("*g = Some((port,") !== known) p.push(`${R}: the ready question holds no secret, and the endpoint with the access token is set only after the right answer`);
    if (!/"server\.lock"/.test(ctx.text("server/data_layout.mjs") || "") || !/export const LOCK_FILE = "server\.lock";/.test(lock)) p.push("server/data_layout.mjs: server.lock stays at the top of the data folder");
    out.push(verdict("data_safety:one-server-per-folder", p));
  }

  // DAT-21 (v1.1.10): a small JSON file that cannot be read is never taken for an empty one
  {
    const S = "server/safe_json_store.mjs"; const s = stripJsComments(ctx.text(S) || ""); const p = [];
    for (const [file, n] of Object.entries(SAFE_JSON_STORES)) {
      const src = ctx.text(file) || ""; const opened = src.split("createSafeJson({").length - 1;
      if (opened !== n) p.push(`${file}: ${n} small JSON file(s) must be opened through createSafeJson(), found ${opened}`);
      if (src.split(".ready()").length - 1 < 1) p.push(`${file}: a change must ask ready() first`);
    }
    for (const f of ctx.files.keys()) if (/^server\/[^/]+\.mjs$/.test(f) && f !== S && !Object.hasOwn(SAFE_JSON_STORES, f) && ctx.files.get(f).includes("createSafeJson({")) p.push(`${f}: add this store to SAFE_JSON_STORES in tests/guards/data_safety.guard.mjs`);
    if (!/const BUSY_CODES = Object\.freeze\(\["EBUSY", "EACCES", "EPERM"\]\);/.test(s) || !/if \(e\?\.code === "ENOENT"\) break;/.test(s) || !/status = "busy"; cause = e; return;/.test(s)) p.push(`${S}: only a missing file is empty; every other read error is "busy"`);
    if (/log\([^\n]*(?:\.message|String\(e)/.test(s) || !/is damaged \(\$\{damageOf\(e\)\}\)/.test(s)) p.push(`${S}: the log never holds the message of JSON.parse(), which quotes the file`);
    if (!/replace\(\/\^\\uFEFF\/, ""\)/.test(s)) p.push(`${S}: a byte mark in front of the text is not damage`);
    if (!/if \(status === "busy"\) throw unavailable\(/.test(s) || !/try \{ keepOriginal\(\); \} catch \(e\) \{ throw unavailable\(/.test(s) || !/if \(status === "busy" \|\| \(original && !copied\)\) throw unavailable\(/.test(s)) p.push(`${S}: nothing is written over a file that cannot be read, nor over a damaged one without a copy`);
    if (!/backupFile\(dataDir, `\$\{prefix\}\$\{at\}`\), original, \{ flag: "wx", mode: 0o600 \}/.test(s)) p.push(`${S}: the damaged original is copied byte for byte and replaces no older copy`);
    // v1.2.0: one writer for whole files, in a leaf that can never be part of an import circle
    const A = "server/atomic_file.mjs"; const leaf = stripJsComments(ctx.text(A) || "");
    for (const m of leaf.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'`]([^"'`]+)["'`]/g)) if (!m[1].startsWith("node:")) p.push(`${A}: may import node: modules only, found ${m[1]}`);
    for (const n of ["renameWithRetry", "writeFileAtomic", "writeJsonAtomic"]) if (!leaf.includes(`export function ${n}(`)) p.push(`${A}: must export ${n}()`);
    for (const f of new Set([...ctx.files.keys(), ...Object.keys(PRIVATE_ATOMIC_WRITERS)])) {
      if (!/^server\/.+\.mjs$/.test(f) || f === A) continue;
      const found = (ctx.files.get(f) || "").match(TEMP_RENAME)?.length || 0; const allowed = Object.hasOwn(PRIVATE_ATOMIC_WRITERS, f) ? PRIVATE_ATOMIC_WRITERS[f][0] : 0;
      if (found > allowed) p.push(`${f}: ${found} private temp-file rename(s), ${allowed} allowed: use writeFileAtomic() of ${A}`);
      if (found < allowed) p.push(`${f}: only ${found} private temp-file rename(s) left: lower its number in PRIVATE_ATOMIC_WRITERS (tests/guards/data_safety.guard.mjs)`);
    }
    // browser_data.json keeps its own reader (DAT-07), with the same promises
    if (!/replace\(\/\^\\uFEFF\/, ""\)/.test(bstore) || !/\.corrupt-\$\{/.test(bstore) || !/if \(damaged \|\| repaired\)|repaired = true/.test(bstore)) p.push("server/browser_store.mjs: a damaged or repaired browser_data.json is copied before it is written");
    // v1.1.11: a scheduled run is claimed on the disk before anything is started, so a file that cannot be written never costs a second paid run
    if (!/const saved = isDue \? claim\(t, at\) : t;[^\n]*\n\s*runningIds\.add\(id\);/.test(ctx.text("server/scheduler.mjs") || "")) p.push("server/scheduler.mjs: run() must save its claim before it starts");
    out.push(verdict("data_safety:safe-json-stores", p));
  }

  // HST-35 (v1.1.10): Undo, Honey Climb and proof pictures never cost the user a file
  {
    const C = "server/checkpoints.mjs"; const c = stripJsComments(ctx.text(C) || ""); const p = [];
    const back = body(c, "export async function restoreFiles(", "\n}\n") || "";
    const gone = back.indexOf("fs.unlinkSync(abs)") >= 0 ? back.indexOf("fs.unlinkSync(abs)") : back.indexOf("fs.rmSync(abs");
    const ahead = (re) => { const i = back.search(re); return i >= 0 && gone > i; };
    if (!/ignored = await ignoredBefore\(root, from, entries, \[\.\.\.added\]\)/.test(back) || !/"check-ignore", "--no-index", "--"/.test(c)) p.push(`${C}: restoreFiles() must ask the ignore rules of the state before the turn`);
    if (!ahead(/if \(ignored\.has\(rel\)\) \{/)) p.push(`${C}: a file the old rules covered is kept, before anything is deleted`);
    if (!ahead(/if \(unsure\) \{/)) p.push(`${C}: without an answer about the old rules no added file is deleted`);
    if (!ahead(/sameFile\(lstatOf\(abs\), lstatOf\(path\.resolve\(rootAbs, twin\)\)\)/)) p.push(`${C}: a name that differs only in letter case may be the same file, and is never deleted then`);
    if (!/const why = blockedBy\(rel\); if \(why\) failed\.push/.test(back)) p.push(`${C}: a folder in a file's place is looked into before it is replaced`);
    const shield = back.indexOf("const files = wanted.filter((f) => !shielded(f.path));");
    if (shield < 0 || !/const shield = new Map\(\[\.\.\.nested/.test(back) || back.indexOf("checkout-index") < shield || gone < shield) p.push(`${C}: a Git project inside the project is taken out of the list before anything is written or deleted`);
    if (!/"-c", "core\.autocrlf=false", "-c", "core\.eol=lf"/.test(back) || !/\[\["-c", "core\.autocrlf=true"\], restoreSafe\.filter\(\(rel\) => crlf\.has/.test(back)) p.push(`${C}: files that had LF line ends get LF back, and files that had CRLF get CRLF back`);
    if (!/!st\.isSymbolicLink\(\) && withinReal\(rootReal, real\)/.test(body(c, "export function parentInsideRepo(", "\n}\n") || "")) p.push(`${C}: a folder link on the way to a file is never followed, wherever it leads`);
    const added = stripJsComments(ctx.text("server/git_ops.mjs") || "").split('if (code.startsWith("A")) {')[1] || ""; const checked = added.indexOf("noLink(rel, target);");
    if (checked < 0 || checked > added.indexOf('"reset"')) p.push("server/git_ops.mjs: Discard looks for a folder link before it unstages or deletes a new file");
    const climb = stripJsComments(ctx.text("server/hill_climb.mjs") || "");
    if (!/checkpointTree as snapshotTree/.test(idx) || !/restoreFiles\(root, cp\.beforeTree, cp\.afterTree, \{[^\n]*lfPaths:[^\n]*crlfPaths:[^\n]*beganAt:[^\n]*ignoredAtStart:[^\n]*nested: \[\.\.\.\(cp\.omitted \|\| \[\]\), \.\.\.\(safety\.omitted \|\| \[\]\)\]/.test(idx) || !/restoreFiles\(s\.root, to, s\.tree, \{ beganAt:[^\n]*lfPaths:[^\n]*crlfPaths:[^\n]*ignoredAtStart:[^\n]*nested: \[\.\.\.\(was\?\.omitted \|\| \[\]\), \.\.\.s\.omitted\]/.test(climb)) p.push("server/index.mjs, server/hill_climb.mjs: every way back must pass on what the checkpoint remembered (beganAt, lfPaths, crlfPaths, ignoredAtStart) and the nested Git projects of every snapshot");
    if ((idx.match(/\$\{keptSentence\(out\.kept\)\}/g) || []).length !== 2) p.push("server/index.mjs: the chat must name the files Undo kept");
    const shots = stripJsComments(ctx.text("server/proof_capture.mjs") || ""); const shot = body(shots, "async function captureCommand(", "\n}\n") || "";
    if (!/for \(const from of familyOf\(file, \{ strict: true \}\)\) \{[\s\S]*?moveFile\(from, to\);\s*kept\.push\(\{ from, to \}\);/.test(shot) || !/if \(aside && inside\(\)\) for \(const f of familyOf\(file\)\)/.test(shot) || (shots.match(/if \(holdsKept\(slot\.dir\)\) return;/g) || []).length !== 2) p.push("server/proof_capture.mjs: the project's own pictures are noted one by one, put back one by one, and a copy that could not go back is never removed");
    const snap = stripJsComments(ctx.text("server/scoped_snapshots.mjs") || "");
    if (!/for \(const \[k, l\] of oldNames\)/.test(snap) || !/ctx\.links\.has\(keyOf\(segs\.slice\(0, i \+ 1\)\.join\("\/"\)\)\)\)\) return skip\("link"\);/.test(snap)) p.push("server/scoped_snapshots.mjs: a link that is gone is a change too, and what took its place is never removed");
    if (!/for \(const l of scan\.links\)/.test(snap) || !/const blocker = firstInside\(target, relPath\);/.test(snap)) p.push("server/scoped_snapshots.mjs: a new link is a change, and a folder in a file's place is looked into first");
    out.push(verdict("data_safety:undo-keeps-user-files", p));
  }

  // CTX-13 (v1.2.0): the project notepad: the user's lock, the limits, the pin, and Smart Compact that archives first and never hangs
  {
    const p = []; const M = "server/project_memory.mjs"; const S = "server/smart_compact.mjs"; const O = "server/orchestrator.mjs";
    const mem = stripJsComments(ctx.text(M) || ""); const sc = stripJsComments(ctx.text(S) || ""); const o = stripJsComments(orch);
    if (!mem.includes('${byModel ? "AND locked = 0 " : ""}AND superseded_by IS NULL') || (mem.match(/retire\(row, op\.ifRev, [^\n]*, true\);/g) || []).length !== 2) p.push(`${M}: a model's change must carry the lock and the version in the SQL condition itself`);
    if (!/if \(op\.kind === "user_rule" && !isQuote\(op\.text\)\) throw/.test(mem)) p.push(`${M}: a rule of the user must be the user's own words`);
    for (const [name, n] of [["MEMORY_MAX_ENTRIES", 40], ["MEMORY_TEXT_BYTES", 400], ["MEMORY_BLOCK_BYTES", 8192], ["MEMORY_MAX_OPS", 6]]) if (num(new RegExp(`export const ${name} = ([\\d_]+);`), mem) !== n) p.push(`${M}: ${name} must be ${n}`);
    if ((mem.match(/\bmustFit\(projectId, /g) || []).length !== 4 || !/Math\.min\(MEMORY_BLOCK_BYTES, Number\(usableTokens\) \* 0\.05 \* 4, Number\(promptBytes\) \* 0\.1\)/.test(mem)) p.push(`${M}: every way in checks the limits, and a small window gets a small notepad`);
    if (!/return Math\.max\(0, \.\.\.\[note, pad\]\.filter\(/.test(stripJsComments(meter))) p.push("server/context_meter.mjs: pinnedBytes() must protect the notepad like the Fresh Start note");
    if (!/else if \(!turn\?\.memoryFrom\) out = no\(/.test(o) || !/if \(turn && userTurn\(options\) && project\?\.id && [^\n]*this\.mode\(threadId\) !== "readonly"\) turn\.memoryFrom = true;/.test(o)) p.push(`${O}: only a turn the user started, outside a Read-Only chat, may change the notepad`);
    if (!/return \{ text: known === hash \? "" : text \|\| \(known \? EMPTY_MEMORY : ""\), hash \};/.test(o)) p.push(`${O}: a new session gets the notepad, a resumed one only a changed or emptied one`);
    if (!/store\.setMessages\(threadId, next, \{ requireArchive: true \}\);/.test(sc) || !/Promise\.race\(\[work\(\)\.catch\([^\n]*, limit\]\)/.test(sc) || !/seats: \[\]/.test(sc) || !/readOnly: true, cwd: dir, threadId: null/.test(sc)) p.push(`${S}: archive first, one read-only run of the low-cost seat, and a time limit`);
    if (num(/export const SYNC_TIMEOUT_AUTO_MS = ([\d_]+);/, sc) > 45_000 || num(/export const SYNC_TIMEOUT_MANUAL_MS = ([\d_]+);/, sc) > 60_000) p.push(`${S}: compaction waits at most 45 or 60 seconds for the notepad`);
    if (!/if \(facts\) return \{ ok: false, staged: false, needsConfirm: "project_notepad"/.test(stripJsComments(bsync))) p.push("server/backup_sync.mjs: a restore that would drop the notepad must ask first");
    out.push(verdict("data_safety:project-memory", p));
  }

  // DAT-23 (v1.3.1): the secret cleaner is never off, and taking marks out of a text never joins a split key
  {
    const p = []; const C = "server/secret_cleaner.mjs"; const K = "server/keystore.mjs";
    for (const [rel, text] of ctx.files) {
      const inServer = /^server\/[^/]+\.mjs$/.test(rel);
      if (!inServer && !/^tests\/[^/]+\.test\.mjs$/.test(rel)) continue;
      const bad = inServer ? SCRUB_OFF : [[SCRUB_STUB, "a cleaner that does nothing, so the test proves nothing about secrets"]];
      if (!text.includes("scrub") || !bad.some(([re]) => re.test(text))) continue; // comments are only taken out of a file that could be wrong
      const code = stripJsComments(text);
      for (const [re, what] of bad) { const m = re.exec(code); if (m) p.push(`${rel}: ${what} (${m[0].replace(/\s+/g, " ").slice(0, 80)}): use ${inServer ? `combineScrub() of ${C}` : "scrubWorkerText"}`); }
    }
    for (const [f, fn] of [["server/project_memory.mjs", "cleanFact"], ["server/rotation_recap.mjs", "cleanHandoff"]]) if (!/\bcleanUntilStable\(raw, \{ scrub, marks: \w+, tidy \}\)/.test(body(stripJsComments(ctx.text(f) || ""), `export function ${fn}(`, "\n}\n") || "")) p.push(`${f}: ${fn}() must clean with cleanUntilStable() of ${C}`);
    if (/from "\.\/state_store\.mjs"/.test(ctx.text(K) || "")) p.push(`${K}: must not import state_store.mjs, or every module that needs scrubWorkerText() stands in an import circle`);
    const code = (f) => stripJsComments(ctx.text(f) || ""); const must = (ok, detail) => { if (!ok) p.push(detail); };
    const RET = "server/worker_return.mjs"; const ret = code(RET); const FRESH = "server/fresh_start.mjs"; const fresh = code(FRESH); const note = body(fresh, "export function buildNote(", "\n}\n") || ""; const LOOP = "server/stuck_loop.mjs"; const std = code("server/studio.mjs");
    must(/neutralizeReturnLabels = \(s, \{ scrub \} = \{\}\) => cleanUntilStable\(s, \{ scrub \}\)\.replace\(LABEL_ANYWHERE_RE/.test(ret) && /extractBlockedQuestion\(cleanUntilStable\(lines\.at\(-1\), \{ scrub \}\)\)/.test(ret), `${RET}: the return of a bee must be cleaned with cleanUntilStable() of ${C}`);
    must((ret.match(/(?<!const )neutralizeReturnLabels\(/g) || []).length === (ret.match(/, \{ scrub \}\)(?:,|\.trim\(\))/g) || []).length, `${RET}: every neutralizeReturnLabels() gets the cleaner that was passed`);
    must(/const clean = \(l\) => cleanUntilStable\(l, \{ scrub, marks: \[FRESH_NOTE_END\] \}\);/.test(note) && /lines\.map\(clean\)/.test(note) && /\$\{clean\(q\)\}/.test(note) && !/replaceAll\(FRESH_NOTE_END/.test(fresh), `${FRESH}: buildNote() must clean every line and quote with cleanUntilStable() of ${C}`);
    must(/const mask = combineScrub\(scrub\);/.test(fresh) && /const clean = \(s\) => mask\(/.test(fresh) && /quotes, scrub: mask \}\)/.test(fresh) && !/(?<![\w.])scrub\(/.test(fresh), `${FRESH}: createFreshStart() must use combineScrub() everywhere`);
    must(/const mask = combineScrub\(scrub\);/.test(code(LOOP)) && /cleanUntilStable\([^\n]*\{ scrub: mask, tidy \}\)/.test(code(LOOP)) && !/(?<![\w.])scrub\(/.test(code(LOOP)), `${LOOP}: failureTail() must clean with combineScrub() and cleanUntilStable() of ${C}`);
    must(/const scrub = combineScrub\(\(s\) => orch\(\)\.scrub\(s\)\);/.test(std) && !/\bscrubWorkerText\b/.test(std), "server/studio.mjs: its cleaner is combineScrub() around the app's own, which knows the stored keys");
    for (const m of std.matchAll(/(?<!\w|[^.]\.)(parseWorkerReturn|neutralizeReturnLabels|returnLines|failureTail|sealFailureOf|createReportFiles)\(/g)) { const at = m.index + m[0].length - 1; const call = std.slice(at, matchParen(std, at) + 1); must(/\{[^{}]*\bscrub\b[^{}]*\}\)$/.test(call), `server/studio.mjs: ${m[1]}${call.slice(0, 60)} must get { scrub }`); }
    try { // the scanned text itself runs, with the real keystore.mjs behind it
      const src = (ctx.text(C) || "").replace(/"\.\/(keystore|secret_patterns)\.mjs"/g, (_all, name) => JSON.stringify(pathToFileURL(path.join(ctx.root, `server/${name}.mjs`)).href));
      const { cleanUntilStable, combineScrub } = await import(`data:text/javascript;base64,${Buffer.from(src, "utf8").toString("base64")}`);
      const sign = "Zx9kQ2mV7bN4tR8wLp3sYc6dFa1gHj5eUi0oKq7W"; const key = `ghp_${sign}`; const marks = ["<!--", "-->", "```"]; const seen = (t, s = sign) => { for (let i = 0; i + 8 <= s.length; i++) if (t.includes(s.slice(i, i + 8))) return true; return false; };
      for (const x of [...marks, "\u200B", "<!<!----"]) for (const at of [2, 20, 35]) if (seen(cleanUntilStable(`a ${key.slice(0, at)}${x}${key.slice(at)} b`, { marks }))) p.push(`${C}: a key that ${JSON.stringify(x)} splits at ${at} must stay hidden as a whole`);
      if (seen(cleanUntilStable(`Token\`\`\`${key} and ${key.slice(0, 36)}\`\`\`${key.slice(36)}`, { marks }))) p.push(`${C}: a mark between a word and a key must keep them apart`);
      if (seen(cleanUntilStable(`a ${key.slice(0, 20)}#${key.slice(20)} b`, { tidy: (t) => t.replaceAll("#", "") }))) p.push(`${C}: what tidy() joins must be masked again in the same pass`);
      if (cleanUntilStable("a My```Own-Key b", { marks, scrub: (s) => s.replaceAll("My```Own-Key", "[redacted]") }) !== "a [redacted] b") p.push(`${C}: a stored key that holds a mark must be hidden`);
      const stored = "My```Own-Key"; const both = cleanUntilStable(`a ${stored} b ${key.slice(0, 38)}\`\`\`${key.slice(38)} c`, { marks, scrub: (s) => s.replaceAll(stored, "[redacted]") }); if (both !== "a [redacted] b [redacted] c") p.push(`${C}: two secrets that only different readings find must both stay hidden`);
      const aws = `AKIA${"Z9Q2M7B4T8W3Y6D1"}`; if (seen(cleanUntilStable(`Token-->${aws.slice(0, 7)}-->${aws.slice(7)}-->js`, { marks }), aws)) p.push(`${C}: a key with a word glued to both ends must stay hidden`);
      if (seen(cleanUntilStable(`Token-->${key.slice(0, 20)}-->${key.slice(20)}`, { marks }))) p.push(`${C}: a split key behind a word must be joined and kept apart from the word`);
      const over = cleanUntilStable(`My-Own_-->${key.slice(0, 20)}-->${key.slice(20)}`, { marks, scrub: (s) => s.replaceAll(`My-Own_${key.slice(0, 12)}`, "[redacted]") }); if (over.includes("My-Own") || seen(over)) p.push(`${C}: a split key whose second half starts another key must stay hidden as a whole`);
      if (cleanUntilStable("x", { scrub: (s) => `${s}x` }) !== "") p.push(`${C}: a text that never comes to rest must be dropped`);
      if ([undefined, null].some((s) => combineScrub(s)(key) !== "[redacted]") || combineScrub((s) => s.replace("own", "-"))(`own ${key}`) !== "- [redacted]") p.push(`${C}: combineScrub() must always add the general cleaner`);
    } catch (e) { p.push(`${C}: self-test failed: ${e?.message || e}`); }
    out.push(verdict("data_safety:scrub-never-off", p));
  }

  return out;
}
