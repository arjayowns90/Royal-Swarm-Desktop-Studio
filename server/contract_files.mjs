// v1.3.0 (docs/DESIGN_RULES.md MTH-02): which files of docs/production belong to the server, and which are ordinary documents of the project.
//
// Node built-ins only, and it stays that way: studio_ownership.mjs and methods.mjs both need the answer, and methods.mjs reaches studio_ownership.mjs
// through its own imports. Everybody else gets these names from methods.mjs.
import fs from "node:fs";
import path from "node:path";

export const EXPORT_DIR = "docs/production";
export const EXPORT_FILES = Object.freeze({ methods: `${EXPORT_DIR}/methods.json`, assets: `${EXPORT_DIR}/assets.json`, readme: `${EXPORT_DIR}/PRODUCTION_METHODS.md` });
/** What an upgrade found in an older project (server/methods_upgrade.mjs writes it): information for people, never policy. */
export const BASELINE_FILE = `${EXPORT_DIR}/baseline.json`;
/** The only files under docs/production that belong to the server. Every other document there is an ordinary file of the project. */
export const SERVER_CONTRACT_FILES = Object.freeze([EXPORT_FILES.methods, EXPORT_FILES.assets, EXPORT_FILES.readme, BASELINE_FILE]);
const CONTRACT_KEYS = new Set(SERVER_CONTRACT_FILES.map((f) => f.toLowerCase()));
/** One spelling for every way Windows lets you write the same path: slashes, upper case, trailing dots and spaces, a :stream, "." and "..". A ".." at the start of a path that is not absolute stays: it leads out of the folder. */
function plainRel(file, absolute = false) {
  const out = [];
  for (const raw of String(file ?? "").replace(/\\/g, "/").split("/")) {
    const part = raw.trim() === ".." || raw.trim() === "." ? raw.trim() : raw.replace(/:.*$/, "").replace(/[. ]+$/, "").trimStart();
    if (part === "..") { if (out.length && out.at(-1) !== "..") out.pop(); else if (!absolute) out.push(part); } else if (part && part !== ".") out.push(part.toLowerCase());
  }
  return out.join("/");
}
/** The real path, also of a file that does not exist yet: then its nearest existing folder decides. */
function realOf(abs) {
  const rest = [];
  for (let at = abs; ;) {
    try { return path.join(fs.realpathSync.native(at), ...rest); } catch { /* look one folder higher */ }
    const up = path.dirname(at);
    if (up === at) return abs;
    rest.unshift(path.basename(at));
    at = up;
  }
}
/**
 * MTH-02: is this one of the four files only Royal-Swarm writes? The one answer for the detector, the repair filter, grants, merges and the gate.
 * With root, links, short names and hard links are followed as well. file: a path inside the project, or an absolute one.
 */
export function isServerContractFile(file, root = null) {
  if (typeof file !== "string" || !file.trim()) return false;
  const slashed = file.trim().replace(/\\/g, "/").replace(/^\/\/[?.]\/unc\//i, "//").replace(/^\/\/[?.]\//, "");
  const absolute = /^[a-z]:\//i.test(slashed) || slashed.startsWith("/");
  if (!absolute && CONTRACT_KEYS.has(plainRel(slashed))) return true;
  if (!root) return absolute && SERVER_CONTRACT_FILES.some((f) => plainRel(slashed.replace(/^[a-z]:/i, ""), true).endsWith(`/${f.toLowerCase()}`));
  const drive = /^(?:[a-z]:|\/\/[^/]+\/[^/]+(?=\/|$))/i.exec(slashed)?.[0] || ""; // a drive, or the server and share of a network path
  const abs = absolute ? path.resolve(`${drive}/${plainRel(slashed.slice(drive.length), true)}`) : path.resolve(root, plainRel(slashed));
  const low = (p) => p.replace(/\\/g, "/").toLowerCase();
  const real = low(realOf(abs));
  const idOf = (p) => { try { const s = fs.statSync(p, { bigint: true }); return s.isFile() && s.nlink > 1n ? `${s.dev}:${s.ino}` : null; } catch { return null; } };
  const id = idOf(abs);
  return SERVER_CONTRACT_FILES.some((f) => {
    const own = path.resolve(root, f);
    return low(own) === low(abs) || low(realOf(own)) === real || (id !== null && idOf(own) === id);
  });
}
/** MTH-04: a human document of docs/production (.md or .txt), and never one of the server's four. */
export function isProductionDoc(file, root = null) {
  const rel = plainRel(file);
  return rel.startsWith(`${EXPORT_DIR}/`) && /\.(?:md|txt)$/.test(rel) && !String(file).split(/[\\/]/).includes("..") && !/[*?:]/.test(String(file)) && !isServerContractFile(file, root);
}
