// v1.1.10 (BUG-03): a folder for test projects that the app itself accepts. No test in here.
// A checkout below a protected folder (.gemini, .ssh ...) or a TEMP inside AppData used to make every project test fail. This helper asks
// the app's own rule about the project folder AND the planned.md beside it, then takes the first parent that passes:
// RSDS_TEST_WORK_ROOT, the normal temp folder, the Public folder of Windows. The rule itself is never changed for a test.
// Only the one new folder is removed again (tests/temp_dirs.mjs); the parent never is.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sensitiveFolderReason } from "../server/state_store.mjs";
import { tempDir } from "./temp_dirs.mjs";

/** The parents to try, best first. */
export const workParents = (env = process.env) => [env.RSDS_TEST_WORK_ROOT, os.tmpdir(), process.platform === "win32" ? env.PUBLIC : null].filter(Boolean).map((p) => path.resolve(p));

/** Why a test project may not live in this folder, or null. The wizard also refuses all of AppData. */
export function workFolderProblem(dir) {
  if (path.resolve(dir).split(/[\\/]+/).some((s) => s.toLowerCase() === "appdata")) return "inside AppData";
  const plan = path.join(dir, "planned.md");
  return sensitiveFolderReason(dir) || sensitiveFolderReason(dir, { extra: true }) || sensitiveFolderReason(plan, { extra: true, main: dir });
}

/** One new, empty, uniquely named folder for test projects. It goes away by itself after the tests of the file. */
export function workDir(prefix = "rsds-work-", { parents = workParents() } = {}) {
  const why = [];
  for (const parent of parents) {
    const problem = workFolderProblem(path.join(parent, `${prefix}probe`));
    if (problem) { why.push(`${parent}: ${problem}`); continue; }
    try { fs.accessSync(parent, fs.constants.W_OK); return tempDir(prefix, parent); } catch (e) { why.push(`${parent}: ${e.code || e.message}`); }
  }
  throw new Error(`no folder for test projects (${why.join("; ")}). Set RSDS_TEST_WORK_ROOT to a normal, writable folder.`);
}
