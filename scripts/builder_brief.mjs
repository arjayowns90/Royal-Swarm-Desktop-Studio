#!/usr/bin/env node
// The design rules and builder cards for a coding session started outside the app: the same block a bee gets in its brief (WRK-02).
// Read-only, it writes no file.
//   node scripts/builder_brief.mjs --files server/scheduler.mjs,server/workflows.mjs [--task "what to do"] [--type code|fix] [--strict]
// --strict checks that the wave fits into one brief. The brief on stdout stays the same, the reasons go to stderr:
//   exit 3 when a matching card is dropped, or when several files lose rules (split the wave then);
//   one file with too many rules passes, with the list of rules to read in full; a file without a card is only a warning.
//   A pattern or a folder (server/*.mjs, src-tauri/) counts as several files. The tests of a wave (tests/**) do not count.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DESIGN_RULES_DOC, normalizeRulePath, resolveDesignRulesForTask } from "../server/design_rules.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "usage: node scripts/builder_brief.mjs --files <a,b> [--task <text>] [--type code|fix] [--strict]\n";

/** Does the wave fit into one brief? Says on stderr what does not, and returns the exit code: 0 or 3. */
function strictCheck(brief, owns, warn) {
  const cutRules = [...brief.shortenedRuleIds, ...brief.droppedRuleIds];
  const sources = owns.filter((f) => !/^(?:\.\/)?tests\//i.test(f.replaceAll("\\", "/")));
  const severalFiles = sources.some((f) => /[*?]|[\\/]$/.test(f)) || new Set(sources.map(normalizeRulePath)).size > 1;
  let code = 0;
  if (brief.droppedCards.length) { code = 3; warn(`FAIL: no room for these matching cards, split the wave: ${brief.droppedCards.join(", ")}\n`); }
  if (cutRules.length && severalFiles) { code = 3; warn(`FAIL: several files, and these rules are shortened or dropped, split the wave: ${cutRules.join(", ")}\n`); }
  else if (cutRules.length) warn(`NOTE: read these rules in full in ${DESIGN_RULES_DOC} before you edit: ${cutRules.join(", ")}\n`);
  if (brief.uncoveredFiles.length) warn(`WARNING: no builder card covers these files: ${brief.uncoveredFiles.join(", ")}\n`);
  return code;
}

/** Returns the exit code: 0, 2 for wrong arguments, or 3 when --strict finds that the wave does not fit. */
export function briefMain(args, { write = (text) => process.stdout.write(text), warn = (text) => process.stderr.write(text) } = {}) {
  const got = { "--files": [], "--task": [], "--type": [] };
  let key = null; let strict = false;
  for (const a of args) {
    if (a === "--strict") { strict = true; key = null; }
    else if (Object.hasOwn(got, a)) key = a;
    else if (key && !a.startsWith("--")) got[key].push(a);
    else { write(USAGE); return 2; }
  }
  const owns = got["--files"].flatMap((f) => f.split(",")).map((f) => f.trim()).filter(Boolean);
  const type = got["--type"].join(" ") || "code";
  if (!owns.length || !["code", "fix"].includes(type) || (args.includes("--task") && !got["--task"].length)) { write(USAGE); return 2; }
  const brief = resolveDesignRulesForTask({ projectPath: ROOT, item: { taskType: type, task: got["--task"].join(" "), owns } });
  write(`${brief.block}\n`);
  return strict ? strictCheck(brief, owns, warn) : 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) process.exitCode = briefMain(process.argv.slice(2));
