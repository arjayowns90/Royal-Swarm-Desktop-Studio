#!/usr/bin/env node
// The design rules and builder cards for a coding session started outside the app: the same block a bee gets in its brief (WRK-02).
// Read-only, it writes no file.
//   node scripts/builder_brief.mjs --files server/scheduler.mjs,server/workflows.mjs [--task "what to do"] [--type code|fix]
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveDesignRulesForTask } from "../server/design_rules.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "usage: node scripts/builder_brief.mjs --files <a,b> [--task <text>] [--type code|fix]\n";

/** Returns the exit code: 0, or 2 for wrong arguments. */
export function briefMain(args, { write = (text) => process.stdout.write(text) } = {}) {
  const got = { "--files": [], "--task": [], "--type": [] };
  let key = null;
  for (const a of args) {
    if (Object.hasOwn(got, a)) key = a;
    else if (key && !a.startsWith("--")) got[key].push(a);
    else { write(USAGE); return 2; }
  }
  const owns = got["--files"].flatMap((f) => f.split(",")).map((f) => f.trim()).filter(Boolean);
  const type = got["--type"].join(" ") || "code";
  if (!owns.length || !["code", "fix"].includes(type) || (args.includes("--task") && !got["--task"].length)) { write(USAGE); return 2; }
  write(`${resolveDesignRulesForTask({ projectPath: ROOT, item: { taskType: type, task: got["--task"].join(" "), owns } }).block}\n`);
  return 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) process.exitCode = briefMain(process.argv.slice(2));
