// v1.3.0 (WRK-44, HST-36): the folders Royal-Swarm itself puts into or beside a project, and the one list every project walker skips.
//
//   <project>/.royalswarm/wt/<workerId>          a bee's checkout (the default place)
//   <project>/.royalswarm/trash/<workerId>       a parked checkout on its way out
//   <parent>/.royalswarm-wt/<projectHash>/<id>   the same beside the repository, when the user chose that in Settings
//
// Node built-ins only and no import from this project: checkpoints.mjs and the walkers all read it, so it can never be part of a circle.
import path from "node:path";

export const MANAGED_DIR = ".royalswarm";
export const SIBLING_DIR = ".royalswarm-wt";
export const WT_DIR = "wt";
export const TRASH_DIR = "trash";
/** The trash beside sibling and AppData checkouts. The dot keeps it apart from every worker id. */
export const DOT_TRASH_DIR = ".trash";
/** Lowercase names of folders no project walker may ever enter: they hold whole copies of the project. */
export const RSDS_INTERNAL_SKIP_DIRS = Object.freeze([MANAGED_DIR, SIBLING_DIR]);

const MANAGED_RES = Object.freeze([
  /^(.*[\\/]\.royalswarm[\\/]wt)[\\/][^\\/]+/i,
  /^(.*[\\/]\.royalswarm-wt[\\/][0-9a-f]{12})[\\/][^\\/]+/i,
  /^(.*[\\/]worktrees[\\/][0-9a-f]{12})[\\/][^\\/]+/i, // <dataDir>/worktrees/<projectHash>/<workerId>, the only place before v1.3.0
]);

/** The folder that holds the checkout `cwd` lies in, or null outside of one. The innermost wins. */
export function worktreeCeiling(cwd) {
  if (typeof cwd !== "string" || !cwd) return null;
  const abs = path.resolve(cwd);
  let best = null;
  for (const re of MANAGED_RES) { const m = re.exec(abs); if (m && (!best || m[1].length > best.length)) best = m[1]; }
  return best;
}

/**
 * HST-36: the environment for Git and for every program a bee starts inside a managed checkout. Git looks for a repository in the parent
 * folders when a checkout has lost its .git link, and the next one up is the user's own project. It stops at this folder instead.
 */
export function ceilingEnv(cwd, env = process.env) {
  const stop = worktreeCeiling(cwd);
  if (!stop) return {};
  const key = Object.keys(env || {}).find((k) => k.toUpperCase() === "GIT_CEILING_DIRECTORIES") || "GIT_CEILING_DIRECTORIES";
  const before = String(env?.[key] || "");
  return { [key]: [stop, ...(before ? [before] : [])].join(path.delimiter) };
}
