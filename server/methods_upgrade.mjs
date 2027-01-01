// v2.9.0 Phase 7 (docs/DESIGN_RULES.md MTH-01..MTH-08): Read-Only Existing-Project Audit & Non-Destructive Checkpointed
// Production Methods Upgrade.
//
//  - auditProjectMethods() is STRICTLY READ-ONLY: zero files created/modified/deleted, zero SQLite rows written.
//  - applyMethodUpgrade() requires explicit user approval (approvedBy === "user_click"), creates a non-destructive
//    checkpoint backup FIRST, persists the authoritative contract revision + locked Wave 0 gate in SQLite, and writes
//    hash-checked exports (docs/production/methods.json, assets.json, PRODUCTION_METHODS.md, baseline.json).
//  - Legacy placeholder debt recorded in baseline.json is tracked separately from newly introduced regressions.
//
// Owns: looking at an older project, proposing a contract for it, and applying that contract after the user's click.
// Does NOT own: the contract rules (methods.mjs), the gate (production_gate.mjs), the detectors (method_checks.mjs).
// Data flow: audit: files -> profile -> proposal and debt, nothing written. Apply: backup -> revision and gate -> exports -> baseline.
// Partners: v2_routes.mjs (routes), web/methods_upgrade.js (dialog), checkpoints.mjs, godot_capture.mjs, proof_capture.mjs.
// Rules: MTH-01, MTH-02, MTH-05, MTH-06.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { snapshotTree } from "./checkpoints.mjs";
import { canonicalJson, createMethodStore } from "./db_store.mjs";
import { validateVerifierCommand } from "./hill_verify.mjs";
import { pickProofScene } from "./godot_capture.mjs";
import { DRAW_CALLS, RASTER, TEST_FILE_RE, auditObligations, findConsumers, inspectImageFile, isAssetFile, runDetectors } from "./method_checks.mjs";
import { artStateOf,
  ART_CHECKLIST_ID,
  BASELINE_FILE,
  EXPORT_DIR,
  EXPORT_FILES,
  METHODS_SCHEMA_VERSION,
  canonicalContract,
  checkExportDrift,
  hashContract,
  hashInputs,
  isRetired,
  serializeContract,
  sortedPaths,
  validateContract,
  validateGlob,
  writeExports,
} from "./methods.mjs";
import { productionGateOf } from "./production_gate.mjs";
import { probeToolchain } from "./proof_capture.mjs";
import { SCAN_SKIP_DIRS, detectGameEngine } from "./studio_ownership.mjs";
import { arr, isObj } from "./shared_utils.mjs";

export { BASELINE_FILE };
export const METHODS_UPGRADE_PATH = /^\/api\/projects\/([A-Za-z0-9._:-]{1,128})\/methods\/(audit|upgrade|checklist)$/;

// ==== Limits and file kinds ====
const MAX_SCAN_ENTRIES = 25_000;
const MAX_SCAN_FILES = 4_000;
const MAX_HASH_BYTES = 4 * 1024 * 1024;
const MAX_UPGRADE_BODY_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set([
  ...SCAN_SKIP_DIRS,
  "build",
  "out",
  ".godot",
  ".import",
  "library",
  "temp",
  "obj",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
]);

const SOURCE_EXTS = new Set([
  ".gd", ".gdshader", ".tscn", ".tres", ".cs", ".cpp", ".cc", ".c", ".h", ".hpp",
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".html", ".css", ".scss",
  ".rs", ".go", ".py", ".rb", ".lua", ".java", ".kt", ".swift", ".sh", ".ps1",
]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tga", ".psd", ".exr", ".hdr", ".svg"]);
const MODEL_EXTS = new Set([".glb", ".gltf", ".fbx", ".obj", ".blend", ".uasset", ".umap"]);
const AUDIO_EXTS = new Set([".wav", ".ogg", ".mp3", ".flac"]);

const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
const extOf = (p) => path.posix.extname(slash(p)).toLowerCase();
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const prettyJson = (v) => `${JSON.stringify(JSON.parse(canonicalJson(v)), null, 2)}\n`;

// ==== Scan — bounded, read only, never through a link ====
function safeSha256File(root, rel) {
  try {
    const abs = path.join(root, rel);
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > MAX_HASH_BYTES) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  } catch {
    return null;
  }
}

function readJsonQuiet(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_HASH_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Bounded read-only project scan (never follows symlinks, skips build/VCS output). */
function scanProjectTree(projectDir) {
  const files = [];
  const topDirs = new Set();
  const topFiles = new Set();
  let entries = 0;
  let truncated = false;

  const visit = (rel, depth) => {
    if (truncated) return;
    let ents;
    try {
      ents = fs.readdirSync(path.join(projectDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      if (++entries > MAX_SCAN_ENTRIES || files.length >= MAX_SCAN_FILES) {
        truncated = true;
        return;
      }
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const lower = e.name.toLowerCase();
      if (e.isDirectory()) {
        if (lower.startsWith(".") || SKIP_DIRS.has(lower) || r.toLowerCase() === EXPORT_DIR) continue;
        if (depth === 0) topDirs.add(e.name);
        visit(r, depth + 1);
      } else if (e.isFile()) {
        if (depth === 0) topFiles.add(e.name);
        files.push(r);
      }
    }
  };

  visit("", 0);
  return { files, topDirs: [...topDirs], topFiles: [...topFiles], truncated };
}

/** Detect engine, project kind, and frameworks from files on disk (strictly read-only). */
function detectProjectProfile(projectDir, scan) {
  const game = detectGameEngine(projectDir);
  const pkg = readJsonQuiet(path.join(projectDir, "package.json"));
  const deps = { ...(isObj(pkg?.dependencies) ? pkg.dependencies : {}), ...(isObj(pkg?.devDependencies) ? pkg.devDependencies : {}) };
  const depNames = Object.keys(deps).map((k) => k.toLowerCase());
  const hasFile = (name) => scan.topFiles.some((f) => f.toLowerCase() === name.toLowerCase());
  const hasDir = (name) => scan.topDirs.some((d) => d.toLowerCase() === name.toLowerCase());

  const frameworks = [];
  for (const [dep, label] of [
    ["react", "React"], ["vue", "Vue"], ["svelte", "Svelte"], ["next", "Next.js"], ["vite", "Vite"],
    ["astro", "Astro"], ["express", "Express"], ["fastify", "Fastify"], ["electron", "Electron"],
    ["@tauri-apps/api", "Tauri"], ["@tauri-apps/cli", "Tauri"],
  ]) {
    if (depNames.includes(dep) && !frameworks.includes(label)) frameworks.push(label);
  }

  if (game.engine !== "generic") {
    return { kind: "game", engine: game.engine, engineRoot: game.root, frameworks: [game.engine[0].toUpperCase() + game.engine.slice(1), ...frameworks] };
  }
  const hasTauri = hasDir("src-tauri") || fs.existsSync(path.join(projectDir, "src-tauri", "Cargo.toml")) || depNames.some((d) => d.startsWith("@tauri-apps/"));
  const hasElectron = depNames.includes("electron");
  const hasCargo = hasFile("Cargo.toml");
  let cargoText = "";
  if (hasCargo) {
    try { cargoText = fs.readFileSync(path.join(projectDir, "Cargo.toml"), "utf8"); } catch { cargoText = ""; }
  }
  if (hasTauri || hasElectron || /\b(?:tauri|eframe|egui|iced|slint|wry)\b/i.test(cargoText)) {
    const engine = hasTauri ? "tauri" : hasElectron ? "electron" : "rust_desktop";
    if (hasTauri && !frameworks.includes("Tauri")) frameworks.unshift("Tauri");
    return { kind: "desktop", engine, engineRoot: "", frameworks };
  }
  const hasWebDir = hasDir("web") || hasDir("public") || hasFile("index.html") || scan.files.some((f) => f.toLowerCase().endsWith(".html"));
  if (frameworks.some((f) => ["React", "Vue", "Svelte", "Next.js", "Vite", "Astro", "Express", "Fastify"].includes(f)) || hasWebDir) {
    return { kind: "web", engine: "web", engineRoot: "", frameworks: frameworks.length ? frameworks : ["HTML/JS"] };
  }
  if (hasCargo) return { kind: "cli", engine: "rust", engineRoot: "", frameworks: ["Rust"] };
  if (hasFile("go.mod")) return { kind: "cli", engine: "go", engineRoot: "", frameworks: ["Go"] };
  if (hasFile("pyproject.toml") || hasFile("requirements.txt") || scan.files.some((f) => extOf(f) === ".py")) {
    return { kind: "cli", engine: "python", engineRoot: "", frameworks: ["Python"] };
  }
  if (pkg) return { kind: "cli", engine: "node", engineRoot: "", frameworks: ["Node.js"] };
  return { kind: "cli", engine: "custom", engineRoot: "", frameworks: [] };
}

// ==== What the scan finds — folders, test commands and art in use ====
/** Can a contract name this file or folder? Its paths take no "@", "#", "[" and the like (validateGlob), but real names have them. */
const nameable = (p) => validateGlob(p).ok && !/[*?]/.test(p);

/** Build safe, non-project-wide globs for source/asset folders present in the project. */
function scopedGlobs(files, fallbackGlobs) {
  const dirs = new Set();
  for (const f of files) {
    const seg = slash(f).split("/")[0];
    if (seg && f.includes("/") && nameable(seg)) dirs.add(`${seg}/**`);
  }
  const list = [...dirs].sort().slice(0, 12);
  return list.length ? list : fallbackGlobs;
}

/** Detect safe, contract-valid verification commands from package.json / test files (read-only). */
function detectSafeChecks(projectDir) {
  const checks = [];
  const pkg = readJsonQuiet(path.join(projectDir, "package.json"));
  const testScript = typeof pkg?.scripts?.test === "string" ? pkg.scripts.test.trim() : "";
  const plainNode = /^node(?:\.exe)?((?:\s+[^\s|&;<>$%"'`^()!]+)+)\s*$/.exec(testScript);
  if (plainNode && !/no test specified/i.test(testScript)) {
    const command = { cmd: process.execPath, args: plainNode[1].trim().split(/\s+/), timeoutSec: 120 };
    if (validateVerifierCommand(command, { resolve: false }).ok) {
      checks.push({ id: "unit_tests", label: "Project test suite", command, mandatory: true });
    }
  }
  return checks;
}

const ART_ID = ART_CHECKLIST_ID;
const MAX_ART_FILES = 12;
const MAX_ART_CANDIDATES = 400;
/** Folders with source art and references: they never ship, and nothing in them shows that the game uses a picture. */
const SCRATCH_DIRS = new Set(["art_source", "source_art", "references", "concepts", "mockups", "addons"]);

/** isScratch(rel) for one project: scratch folders, comparison_* files, and folders Godot itself ignores (.gdignore). */
function scratchTest(files, engineRoot) {
  const ignored = files.filter((f) => path.posix.basename(f).toLowerCase() === ".gdignore").map((f) => path.posix.dirname(f)).filter((d) => d !== "." && d !== engineRoot).map((d) => `${d.toLowerCase()}/`);
  return (rel) => {
    const low = slash(rel).toLowerCase();
    const parts = low.split("/");
    return parts.some((p) => SCRATCH_DIRS.has(p)) || parts.at(-1).startsWith("comparison_") || ignored.some((d) => `${low}/`.startsWith(d));
  };
}
/** How code can name a picture without meaning another one: its file name, or as many folders before it as it takes. */
function namesFor(files, engineRoot) {
  const inner = (f) => (engineRoot ? f.slice(engineRoot.length + 1) : f).toLowerCase();
  const byName = new Map();
  for (const f of files) {
    const n = path.posix.basename(f).toLowerCase();
    byName.set(n, [...(byName.get(n) || []), inner(f)]);
  }
  return (f) => {
    const own = inner(f);
    const same = byName.get(path.posix.basename(own)).filter((x) => x !== own);
    const parts = own.split("/");
    for (let n = 1; n <= parts.length; n++) {
      const tail = parts.slice(-n).join("/");
      if (!same.some((x) => x === tail || x.endsWith(`/${tail}`))) return [tail];
    }
    return [`res://${own}`];
  };
}

/**
 * v2.9.1 (MTH-05): the art an upgrade may ask for. Only pictures the game itself uses become a required asset, because the
 * gate's own audit would call every other one missing for ever. Art that nothing uses yet is listed, but not required.
 * retired (MTH-15): what the user took off the checklist. It leaves before any limit, so it never takes the place of a picture that counts.
 */
function proposeArt({ files, allImages, detected, projectDir, retired = [] }) {
  const pillarId = "visual_slice"; const engineRoot = slash(detected.engineRoot); const isScratch = scratchTest(files, engineRoot);
  if (!allImages.length) return isRetired("assets/hero.png", retired) ? [] : [{ id: "hero_art_asset", pillarId, state: "missing", required: true, files: ["assets/hero.png"] }];
  const candidates = allImages.filter((f) => nameable(f) && (!engineRoot || f.startsWith(`${engineRoot}/`)) && !isScratch(f) && !isRetired(f, retired)).slice(0, MAX_ART_CANDIDATES);
  if (!candidates.length)
    return []; // art is there, only not as a file of the game or under a name a contract cannot hold: do not call it missing
  const names = namesFor(candidates, engineRoot);
  const consumers = engineRoot ? [`${engineRoot}/**`] : [];
  const { found } = findConsumers(projectDir, candidates.map((f) => ({ key: f, file: f, names: names(f), consumers })), { skip: isScratch });
  const problem = (f) => { const r = RASTER.has(extOf(f)) ? inspectImageFile(projectDir, f) : null; return r?.problem === "flat" && r.sure !== true ? null : r?.problem || null; }; // a guess is no reason to leave real art out
  const real = (list) => {
    const out = [];
    for (const f of list) {
      if (out.length >= MAX_ART_FILES) break;
      if (!["flat", "unreadable"].includes(problem(f))) out.push(f);
    }
    return out;
  };
  const entry = (list, required, state = "final") => ({ id: ART_ID, pillarId, state, required, files: list, ...(consumers.length ? { consumers } : {}) });
  const wired = candidates.filter((f) => found.has(f));
  let used = real(wired);
  // the proposal must pass the gate's own audit: a file that does not is left out
  const passes = (list) => auditObligations({ contract: { obligations: [entry(list, true)] }, root: projectDir })[0].state === "final";
  if (used.length && !passes(used)) used = used.filter((f) => passes([f]));
  if (used.length) return [entry(used, true)];
  const loose = real(candidates.filter((f) => !found.has(f)));
  if (loose.length) return [entry(loose, false)];
  const flat = wired.filter((f) => problem(f) === "flat").slice(0, MAX_ART_FILES); // the game shows nothing but flat stand-ins: real art is still owed
  return flat.length ? [entry(flat, true, "placeholder")] : [];
}

// ==== The art checklist — what a change would do, before anybody clicks (MTH-15) ====
/** The checklist of a contract in the one form every caller compares: { files, retired }, both sorted. */
export function artChecklistOf(contract) {
  return { files: sortedPaths(arr(contract?.obligations).find((o) => o?.id === ART_ID)?.files), retired: sortedPaths(contract?.retiredArt) };
}
const imagesOf = (projectDir) => { const scan = scanProjectTree(projectDir); return { scan, images: scan.files.filter((f) => IMAGE_EXTS.has(extOf(f))) }; };
/**
 * What the user or the Queen names, as entries of retiredArt: a picture by its exact path, a folder with everything in it, or the start of names
 * ("art/mack_" -> "art/mack_*"). A name that fits no picture and nothing on the checklist is refused, so a slip of the pen retires nothing.
 */
export function expandArtNames({ projectDir, contract, names }) {
  const listed = artChecklistOf(contract).files;
  const { images } = imagesOf(projectDir);
  const known = sortedPaths([...listed, ...images]);
  return sortedPaths(arr(names).map((raw) => {
    const name = slash(typeof raw === "string" ? raw.trim() : "");
    const bare = name.replace(/\/+$/, "");
    const v = validateGlob(bare);
    if (!v.ok) throw httpError(400, v.reason);
    const exact = known.find((f) => f.toLowerCase() === bare.toLowerCase());
    if (exact) return exact;
    const inside = known.find((f) => f.toLowerCase().startsWith(`${bare.toLowerCase()}/`));
    if (inside) return inside.slice(0, bare.length);
    const glob = /[*?]/.test(bare) || name.endsWith("/") ? bare : `${bare}*`;
    if (!known.some((f) => isRetired(f, [glob]))) throw httpError(400, `No picture of this project fits "${bare.slice(0, 120)}".`);
    return glob;
  }));
}
/**
 * The contract with a new checklist, and every effect of it in words. files / retired: the wanted end state; what is left out stays. When retiring or removing
 * empties the item, it is filled again with art the game uses now, or it goes. Giving the resulting value back in makes the same contract, also when
 * the new item is not required any more. state: the value with the whole item, for everybody who compares what was shown with what is saved.
 * -> { contract, before, value: { files, retired }, state: { files, retired, art }, off, on, retire, back, covers, outcome: "same" | "kept" | "refilled" | "dropped", note }
 */
export function planArtChecklist({ projectDir, contract, files = null, retired = null }) {
  const before = artChecklistOf(contract);
  const nextRetired = sortedPaths(retired ?? before.retired);
  const has = (list, f) => list.some((x) => x.toLowerCase() === f.toLowerCase());
  const wanted = sortedPaths(files ?? before.files).filter((f) => !isRetired(f, nextRetired));
  const retire = nextRetired.filter((f) => !has(before.retired, f));
  const back = before.retired.filter((f) => !has(nextRetired, f));
  const old = arr(contract.obligations).find((o) => o?.id === ART_ID) || null;
  const fresh = wanted.filter((f) => !has(before.files, f));
  let seen = null;
  const look = () => (seen ??= imagesOf(projectDir));
  if (fresh.length) {
    const strange = fresh.find((f) => !nameable(f) || !has(look().images, f));
    if (strange) throw httpError(400, `This is not a picture of the project: ${strange.slice(0, 160)}`);
    if (wanted.length > Math.max(MAX_ART_FILES, before.files.length)) throw httpError(400, `The art checklist takes at most ${MAX_ART_FILES} files.`);
  }
  const keep = arr(old?.files).filter((f) => has(wanted, slash(f)));
  let item = old;
  let outcome = "same";
  /** What the emptied list is filled with: the same answer for the change that empties it and for its result given back in. */
  const refill = () => {
    const { scan, images } = look();
    const found = proposeArt({ files: scan.files, allImages: images, detected: detectProjectProfile(projectDir, scan), projectDir, retired: [...nextRetired, ...before.files] }).find((o) => o.id === ART_ID) || null;
    return found ? { ...found, pillarId: old.pillarId } : null;
  };
  const filled = wanted.length && old && before.files.length && !keep.length ? refill() : null;
  if (filled && canonicalJson(sortedPaths(filled.files)) === canonicalJson(wanted)) { item = filled; outcome = "refilled"; } else if (wanted.length) {
    const pillars = arr(contract.pillars);
    const pillarId = old?.pillarId || (pillars.find((p) => p.id === "visual_slice") || pillars.find((p) => p.visual !== false) || pillars[0])?.id;
    if (fresh.length || keep.length !== arr(old?.files).length) { item = { ...(old || { id: ART_ID, pillarId, state: "final", required: true }), files: [...keep, ...fresh] }; outcome = "kept"; }
  } else if (old && before.files.length) {
    item = refill();
    outcome = item ? "refilled" : "dropped";
  }
  const obligations = item === old ? arr(contract.obligations) : old ? arr(contract.obligations).flatMap((o) => (o === old ? (item ? [item] : []) : [o])) : [...arr(contract.obligations), item];
  const next = canonicalContract({ ...contract, obligations, retiredArt: nextRetired });
  const v = validateContract(next);
  if (!v.ok) throw httpError(400, `The art checklist cannot be changed like this: ${v.errors.slice(0, 3).join("; ")}`, { errors: v.errors });
  const value = artChecklistOf(next);
  const off = before.files.filter((f) => !has(value.files, f));
  const on = value.files.filter((f) => !has(before.files, f));
  const covers = retire.length ? sortedPaths(look().images.filter((f) => isRetired(f, retire) && !has(off, f))) : [];
  const note = outcome === "refilled" ? `The checklist would be empty, so it is filled with ${item.required === false ? "art the game does not use yet. That is listed, but not required" : "art the game uses now"} (${on.length}).`
    : outcome === "dropped" ? "The checklist would be empty and no other picture fits, so the contract asks for no existing art any more." : "";
  return { contract: next, before, value, state: artStateOf(next), off, on, retire, back, covers, outcome, note };
}

/**
 * A wish about the checklist in any form, as one plan. wish: the whole end state { files, retired }, or only what changes:
 * { retire, bring_back, remove } with paths, folders or starts of names. The plan's value is always the complete end state.
 * A whole end state may carry the item it was shown with (art, see artStateOf()): when the files on the disk make another one now, it is refused.
 */
export function planArtWish({ projectDir, contract, wish }) {
  const before = artChecklistOf(contract);
  const KEYS = ["files", "retired", "art", "retire", "bring_back", "remove"];
  if (!isObj(wish) || !Object.keys(wish).length || Object.keys(wish).some((k) => !KEYS.includes(k))) throw httpError(400, "It needs paths to retire, bring_back or remove, or the whole list as files and retired.");
  const names = (k) => { const list = wish[k] == null ? [] : Array.isArray(wish[k]) ? wish[k] : [wish[k]]; if (list.length > 400 || list.some((x) => typeof x !== "string" || !x.trim())) throw httpError(400, `"${k}" must be a list of up to 400 paths.`); return sortedPaths(list); };
  const whole = wish.files !== undefined || wish.retired !== undefined;
  if (whole && ["retire", "bring_back", "remove"].some((k) => wish[k] !== undefined)) throw httpError(400, "Give the whole list or only the changes, not both.");
  if (whole) {
    const plan = planArtChecklist({ projectDir, contract, files: wish.files === undefined ? null : names("files"), retired: wish.retired === undefined ? null : names("retired") });
    if (wish.art !== undefined && canonicalJson(plan.state.art) !== canonicalJson(wish.art)) throw httpError(409, "The result changed since you looked at it. Check it again.", { code: "ERR_PLAN_CHANGED" });
    return plan;
  }
  if (wish.art !== undefined) throw httpError(400, "art belongs to a whole list only.");
  const inList = (list, f) => list.some((x) => x.toLowerCase() === f.toLowerCase());
  const back = names("bring_back"); const remove = names("remove");
  const strange = back.find((f) => !inList(before.retired, f)); if (strange) throw httpError(400, `"${strange.slice(0, 120)}" is not retired.`);
  const other = remove.find((f) => !inList(before.files, f)); if (other) throw httpError(400, `"${other.slice(0, 120)}" is not on the checklist.`);
  const raw = wish.retire == null ? [] : [].concat(wish.retire); names("retire");
  const retired = [...before.retired.filter((f) => !inList(back, f)), ...(raw.length ? expandArtNames({ projectDir, contract, names: raw }) : [])];
  return planArtChecklist({ projectDir, contract, files: before.files.filter((f) => !inList(remove, f)), retired });
}

/** The Godot project a capture films, relative to the audited folder: the scene picked for it and whether a contract can name it. */
function proofSceneFor(projectDir, detected) {
  if (detected.engine !== "godot") return null;
  const pick = pickProofScene(path.join(projectDir, detected.engineRoot || ""));
  return { ...pick, fill: pick.ok && ["named", "match"].includes(pick.source) && nameable(pick.scene) ? pick.scene : null };
}

// ==== Proposal — a contract that fits this project, and repair of a broken one ====
/** Build a schema-valid proposed Production Contract tailored to the detected project profile. */
function buildProposedContract({ detected, sourceFiles, assetFiles, projectDir, files, proofScene, retired = [] }) {
  const srcGlobs = scopedGlobs(sourceFiles, ["src/**", "scripts/**", "web/**", "app/**", "bin/**"]);
  const allImages = assetFiles.filter((f) => IMAGE_EXTS.has(extOf(f)));
  const assetGlobs = scopedGlobs(assetFiles, ["assets/**", "art/**", "sprites/**", "textures/**"]);
  const checks = detectSafeChecks(projectDir);

  // v1.1.6 (MTH-09): a game in a subfolder keeps its HUD there. Only for new proposals; an approved contract is never changed
  const engineRoot = slash(detected.engineRoot).replace(/\/+$/, "");
  const hudFolders = ["ui/**", "hud/**", "scripts/ui/**", "src/ui/**"];
  const hudException = {
    id: "registered-hud",
    predicateId: "registered_vector_or_hud",
    grantedBy: "blueprint_approval",
    scope: { paths: [...hudFolders, ...(engineRoot && nameable(engineRoot) ? hudFolders.map((p) => `${engineRoot}/${p}`) : [])] },
    expires: ["contract_change"],
    requiresInstead: "Keep registered vector HUD / UI drawing isolated to its declared UI folders and review visually.",
    ceiling: "PASS",
    recordedAs: "waived",
  };
  const greyboxException = {
    id: "approved-greybox",
    predicateId: "user_approved_greybox",
    grantedBy: "user_click",
    scope: { paths: ["greybox/**", "prototype/**"] },
    expires: ["proof_gate"],
    requiresInstead: "Replace greybox stand-ins with final assets before opening the production gate.",
    ceiling: "MISSING_ASSET",
    recordedAs: "temporary",
  };
  const overrideException = {
    id: "named-override",
    predicateId: "user_override_unproven",
    grantedBy: "user_click",
    scope: { paths: ["tests/**", "fixtures/**"] },
    expires: ["contract_change"],
    requiresInstead: "Keep test fixtures separated from production code; overrides never count as proven.",
    ceiling: "UNVERIFIED",
    recordedAs: "accepted_unproven",
  };

  if (detected.kind === "game") {
    const primitiveLiterals = detected.engine === "godot"
      ? [...DRAW_CALLS.godot]
      : detected.engine === "unity"
        ? [...DRAW_CALLS.unity]
        : [...DRAW_CALLS.other];
    const proofCapture = detected.engine === "godot" && (!detected.engineRoot || nameable(detected.engineRoot))
      ? { adapter: "godot", fps: 12, frames: 24, ...(detected.engineRoot ? { project: detected.engineRoot } : {}), ...(proofScene?.fill ? { scene: proofScene.fill } : {}) }
      : undefined;
    const pillars = [
      {
        id: "visual_slice",
        title: "Core visual & motion slice",
        visual: true,
        hasMotion: true,
        methodId: "authored_2d_assets",
        candidates: [
          { id: "authored_2d_assets", title: "Authored 2D / sprite pipeline" },
          { id: "authored_3d_meshes", title: "Authored 3D mesh & shader pipeline" },
          { id: "hybrid_rendered", title: "Pre-rendered 3D-to-2D sprite pipeline" },
        ],
        observables: [
          { id: "real_assets_rendered", text: "Final authored art assets render cleanly with no primitive stand-ins", level: "must" },
          { id: "motion_readability", text: "Core character and world motion reads clearly across captured frames", level: "must" },
          { id: "lighting_cohesion", text: "Lighting and palette hold cohesive atmosphere across foreground and background", level: "should" },
        ],
        proof: { maxLaunches: 12, maxNewAssets: 6, ...(proofCapture ? { capture: proofCapture } : {}) },
      },
    ];
    const obligations = proposeArt({ files, allImages, detected, projectDir, retired });
    const rules = [
      {
        id: "NO-PRIMITIVE-ART",
        title: "Do not draw primitive stand-in shapes for missing game art",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "visual_slice",
        detector: { id: "literal_token_in_globs", literals: primitiveLiterals, globs: srcGlobs, tier: "block" },
        exceptions: [hudException, greyboxException],
      },
      {
        id: "NO-PLACEHOLDER-WORDS",
        title: "Do not ship placeholder labels or stand-in art markers in gameplay code",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "visual_slice",
        detector: { id: "placeholder_wording_scan", globs: srcGlobs, tier: "block" },
        exceptions: [greyboxException, overrideException],
      },
      {
        id: "NO-FLAT-IMAGES",
        title: "Reject flat single-color or tiny placeholder image assets",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "visual_slice",
        detector: { id: "flat_or_tiny_image", globs: assetGlobs, tier: "block" },
        exceptions: [greyboxException],
      },
    ];
    return canonicalContract({ schemaVersion: METHODS_SCHEMA_VERSION, status: "resolved", pillars, obligations, rules, checks });
  }

  if (detected.kind === "desktop") {
    const pillars = [
      {
        id: "desktop_persistence",
        title: "Real desktop state persistence & UI fidelity",
        visual: false,
        hasMotion: false,
        methodId: "local_storage_roundtrip",
        candidates: [
          { id: "local_storage_roundtrip", title: "Durable local file / SQLite persistence with real restart verification" },
          { id: "native_keystore_store", title: "Native OS store with atomic file fallback" },
        ],
        observables: [
          { id: "persists_across_restart", text: "User changes survive a full process restart and read back identically", level: "must" },
          { id: "clean_error_handling", text: "Missing or corrupt state fails safely without silent data loss", level: "should" },
        ],
        proof: { maxLaunches: 10, maxNewAssets: 4 },
      },
    ];
    const rules = [
      {
        id: "NO-PLACEHOLDER-WORDS",
        title: "Do not ship placeholder or dummy stand-ins in production code",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "desktop_persistence",
        detector: { id: "placeholder_wording_scan", globs: srcGlobs, tier: "block" },
        exceptions: [overrideException],
      },
    ];
    return canonicalContract({ schemaVersion: METHODS_SCHEMA_VERSION, status: "resolved", pillars, obligations: [], rules, checks });
  }

  if (detected.kind === "web") {
    const pillars = [
      {
        id: "web_core_flow",
        title: "End-to-end interactive web flow & real backend state",
        visual: true,
        hasMotion: false,
        methodId: "server_backed_flow",
        candidates: [
          { id: "server_backed_flow", title: "Real server-backed state transitions verified end-to-end" },
          { id: "ssr_form_flow", title: "Server-rendered transactional flow" },
        ],
        observables: [
          { id: "real_state_transition", text: "Core user flow commits a real backend/persistent state change rather than a mocked success screen", level: "must" },
          { id: "layout_clean", text: "Primary viewport renders cleanly without broken controls or placeholder text", level: "should" },
        ],
        proof: { maxLaunches: 10, maxNewAssets: 4 },
      },
    ];
    const rules = [
      {
        id: "NO-PLACEHOLDER-WORDS",
        title: "Do not ship placeholder stand-ins in web application code",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "web_core_flow",
        detector: { id: "placeholder_wording_scan", globs: srcGlobs, tier: "block" },
        exceptions: [overrideException],
      },
    ];
    return canonicalContract({ schemaVersion: METHODS_SCHEMA_VERSION, status: "resolved", pillars, obligations: [], rules, checks });
  }

  // CLI / Custom project
  const pillars = [
    {
      id: "cli_behavior",
      title: "Deterministic CLI execution across varied inputs",
      visual: false,
      hasMotion: false,
      methodId: "verified_cli_pipeline",
      candidates: [
        { id: "verified_cli_pipeline", title: "Real parser & computation verified on varied non-hardcoded inputs" },
        { id: "streaming_cli_pipeline", title: "Streaming line-by-line processor" },
      ],
      observables: [
        { id: "handles_varied_input", text: "Produces accurate, deterministic output on varied inputs rather than hardcoded sample output", level: "must" },
        { id: "clear_exit_codes", text: "Returns clean exit codes and readable diagnostics on invalid input", level: "should" },
      ],
      proof: { maxLaunches: 10, maxNewAssets: 2 },
    },
  ];
  const rules = [
    {
      id: "NO-PLACEHOLDER-WORDS",
      title: "Do not ship placeholder or dummy stand-ins in CLI code",
      type: "ban",
      enforcedBy: "detector",
      pillarId: "cli_behavior",
      detector: { id: "placeholder_wording_scan", globs: srcGlobs, tier: "block" },
      exceptions: [overrideException],
    },
  ];
  return canonicalContract({ schemaVersion: METHODS_SCHEMA_VERSION, status: "resolved", pillars, obligations: [], rules, checks });
}

/**
 * v2.9.1: what is broken in a contract that is already approved, and the same contract with only that put right. Two things are
 * looked at: required art the game does not use, and a Godot capture that names no scene. Nothing is saved here: the user sees the
 * changes and approves them as a new revision, or not. -> { contract, changes: [text] } | null
 */
function repairFor({ contract, detected, projectDir, files, allImages, proofScene }) {
  if (!isObj(contract) || detected.kind !== "game") return null;
  const next = structuredClone(contract);
  delete next.revision;
  const changes = [];
  const old = arr(next.obligations).find((o) => o.id === ART_ID);
  const retired = arr(next.retiredArt);
  const audit = old && old.required !== false ? auditObligations({ contract: { obligations: [old] }, root: projectDir })[0] : null;
  if (audit && audit.state !== "final") {
    // MTH-15: a file that is fine keeps its place, a retired one never comes back
    const good = old.state === "final" ? arr(old.files).filter((f) => !isRetired(f, retired) && auditObligations({ contract: { obligations: [{ ...old, files: [f] }] }, root: projectDir })[0].state === "final") : [];
    const found = proposeArt({ files, allImages, detected, projectDir, retired }).find((o) => o.id === ART_ID) || null;
    const have = new Set(good.map((f) => f.toLowerCase()));
    const more = found?.required === true && found.state === "final" ? found.files.filter((f) => !have.has(f.toLowerCase())) : [];
    const fresh = good.length ? { state: "final", required: true, files: [...good, ...more.slice(0, Math.max(0, MAX_ART_FILES - good.length))], consumers: old.consumers } : found;
    const put = fresh ? { ...old, state: fresh.state, required: fresh.required, files: fresh.files, consumers: fresh.consumers } : null;
    const lost = arr(old.files).filter((f) => !fs.existsSync(path.join(projectDir, f)));
    if (put && !put.consumers) delete put.consumers;
    if (allImages.length && canonicalJson(put) !== canonicalJson(old)) {
      next.obligations = next.obligations.flatMap((o) => (o !== old ? [o] : put ? [put] : []));
      changes.push(put ? `Existing art: ${put.required ? "only the pictures the game really uses are required" : "listed, but not required, because the game uses none of it yet"} (${put.files.slice(0, 4).join(", ")}${put.files.length > 4 ? ` and ${put.files.length - 4} more` : ""}).` : "Existing art: no longer required, because no picture belongs to the game itself.");
      if (lost.length) changes.push(`Not in the project any more, so they leave the checklist (${lost.length}): ${lost.join(", ")}.`);
    }
  }
  const checklistOnly = changes.length > 0; // MTH-15: then nothing that was proven is lost
  let scenes = 0;
  for (const p of arr(next.pillars)) {
    const c = p?.proof?.capture;
    if (c?.adapter !== "godot" || c.scene || !proofScene?.fill || slash(c.project) !== slash(detected.engineRoot))
      continue;
    c.scene = proofScene.fill;
    scenes++;
    changes.push(`Proof picture of "${p.title}": films ${proofScene.fill}.`);
  }
  return changes.length && validateContract(canonicalContract(next)).ok ? { contract: next, changes, checklistOnly: checklistOnly && !scenes } : null;
}

// ==== What stays untouched, and old debt against new mistakes ====
/** Extract blueprint-level grants from a proposed contract so audit simulates approved exceptions accurately. */
function blueprintGrantsOf(contract) {
  const grants = [];
  for (const r of arr(contract?.rules)) {
    for (const x of arr(r?.exceptions)) {
      if (isObj(x?.scope) && !x.scope.kind && x.grantedBy === "blueprint_approval") {
        grants.push({
          id: `preview_${r.id}_${x.id}`,
          ruleId: r.id,
          exceptionId: x.id,
          predicateId: x.predicateId,
          grantedBy: x.grantedBy,
          scope: x.scope,
          ceiling: x.ceiling,
          recordedAs: x.recordedAs,
        });
      }
    }
  }
  return grants;
}

/** Identify working subsystems (code & test suites) that stay 100% intact during upgrade. */
function buildPreservationPlan({ sourceFiles, testSuites, assetFiles }) {
  const byDir = new Map();
  for (const f of sourceFiles) {
    if (TEST_FILE_RE.test(f)) continue;
    const parts = slash(f).split("/");
    const group = parts.length > 1 ? parts.slice(0, Math.min(2, parts.length - 1)).join("/") : "(root)";
    byDir.set(group, (byDir.get(group) || 0) + 1);
  }
  const preservedSystems = [];
  if (testSuites.length) {
    preservedSystems.push({
      id: "existing_tests",
      name: "Existing test suites",
      kind: "tests",
      fileCount: testSuites.length,
      sampleFiles: testSuites.slice(0, 6),
      preserve: true,
      reason: "Kept 100% intact and wired into Wax Seal verification where supported.",
    });
  }
  for (const [group, count] of [...byDir.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    preservedSystems.push({
      id: `sys_${group.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`,
      name: group,
      kind: "code",
      fileCount: count,
      preserve: true,
      reason: "Existing source module stays untouched; only docs/production/* contract files are added.",
    });
  }
  if (assetFiles.length) {
    preservedSystems.push({
      id: "existing_assets",
      name: "Existing project assets",
      kind: "assets",
      fileCount: assetFiles.length,
      preserve: true,
      reason: "All existing art, audio, and model files stay untouched on disk.",
    });
  }
  return {
    summary: `Preserves all ${sourceFiles.length} source file(s), ${testSuites.length} test file(s), and ${assetFiles.length} asset file(s). Only adds 4 files under ${EXPORT_DIR}/.`,
    preservedSystems,
    untouchedFilesCount: sourceFiles.length + assetFiles.length,
    filesToCreate: [EXPORT_FILES.methods, EXPORT_FILES.assets, EXPORT_FILES.readme, BASELINE_FILE],
  };
}

/** Read-only check for an existing active contract in db (never writes). */
function readExistingContract(db, projectId) {
  if (!db || !projectId) return null;
  try {
    const ms = db.methodStore || (typeof db.activeRevision === "function" ? db : null);
    if (ms && typeof ms.activeRevision === "function") {
      const rev = ms.activeRevision(projectId);
      return rev ? { revision: rev.revision, status: rev.status, contractHash: rev.contractHash, contract: rev.contract } : null;
    }
    if (typeof db.prepare === "function") {
      const row = db.prepare("SELECT revision, status, contract_hash, contract_json FROM method_revisions WHERE project_id = ? AND status <> 'superseded' ORDER BY (status = 'approved') DESC, revision DESC LIMIT 1").get(projectId);
      return row ? { revision: row.revision, status: row.status, contractHash: row.contract_hash, contract: JSON.parse(row.contract_json) } : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Separate detector hits into inherited baseline debt vs newly introduced regressions.
 * A hit counts as inherited ONLY when its ruleId + file match a baseline item AND either the file hash is unchanged
 * or the exact (ruleId, file, detail) existed in the baseline snapshot. Newly added files or newly added placeholder
 * violations always surface in `newRegressions`.
 */
export function classifyAgainstBaseline({ hits = [], baseline = null, root = null } = {}) {
  const baseItems = arr(baseline?.items);
  if (!baseItems.length) return { inheritedDebt: [], newRegressions: [...arr(hits)] };
  const byKey = new Map();
  for (const item of baseItems) {
    const k = `${item.ruleId}|${slash(item.file).toLowerCase()}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(item);
  }
  const inheritedDebt = [];
  const newRegressions = [];
  const hashCache = new Map();
  const currentHash = (file) => {
    if (!root) return null;
    const k = slash(file).toLowerCase();
    if (!hashCache.has(k)) hashCache.set(k, safeSha256File(root, file));
    return hashCache.get(k);
  };

  for (const hit of arr(hits)) {
    const k = `${hit.ruleId}|${slash(hit.file).toLowerCase()}`;
    const candidates = byKey.get(k) || [];
    const liveHash = currentHash(hit.file);
    const matched = candidates.find((b) => (
      (b.fileHash && liveHash && b.fileHash === liveHash)
      || (b.detail === hit.detail && (b.line == null || hit.line == null || b.line === hit.line))
    ));
    if (matched) inheritedDebt.push({ ...hit, inherited: true });
    else newRegressions.push({ ...hit, inherited: false });
  }
  return { inheritedDebt, newRegressions };
}

// ==== Audit — writes nothing, neither files nor rows ====
/** MTH-15: a contract with everything the user retired before. Only Bring Back takes an entry off, never a proposal, a model or an upgrade. */
const withRetired = (contract, retired) => canonicalContract({ ...contract, retiredArt: sortedPaths([...arr(contract?.retiredArt), ...retired]) });
/**
 * Strictly Read-Only Existing-Project Audit.
 * Changes ZERO files on disk and ZERO rows in SQLite.
 */
export async function auditProjectMethods({ projectDir, projectId = null, db = null, toolchain = null, askModel = null } = {}) {
  if (typeof projectDir !== "string" || !projectDir.trim()) throw httpError(400, "projectDir is required");
  let st;
  try { st = fs.statSync(projectDir); } catch { st = null; }
  if (!st || !st.isDirectory()) throw httpError(404, "project folder not found");

  const scan = scanProjectTree(projectDir);
  const detected = detectProjectProfile(projectDir, scan);
  const sourceFiles = scan.files.filter((f) => SOURCE_EXTS.has(extOf(f)));
  const assetFiles = scan.files.filter(isAssetFile);
  const testSuites = scan.files.filter((f) => TEST_FILE_RE.test(f));

  const inventory = {
    totalFiles: scan.files.length,
    sourceFiles,
    sourceCount: sourceFiles.length,
    assetFiles,
    assetCount: assetFiles.length,
    assetsByKind: {
      images: assetFiles.filter((f) => IMAGE_EXTS.has(extOf(f))).length,
      models: assetFiles.filter((f) => MODEL_EXTS.has(extOf(f))).length,
      audio: assetFiles.filter((f) => AUDIO_EXTS.has(extOf(f))).length,
    },
    testSuites,
    testCount: testSuites.length,
    truncated: scan.truncated,
  };

  const proofScene = proofSceneFor(projectDir, detected);
  const { contract: activeContract = null, ...existing } = readExistingContract(db, projectId) || {};
  const checklist = artChecklistOf(activeContract);
  let proposedContract = buildProposedContract({ detected, sourceFiles, assetFiles, projectDir, files: scan.files, proofScene, retired: checklist.retired });
  proposedContract = withRetired(proposedContract, checklist.retired);
  if (typeof askModel === "function") {
    try {
      const refined = await askModel({ projectId, detected, inventory: { totalFiles: inventory.totalFiles, sourceCount: inventory.sourceCount, assetCount: inventory.assetCount, testCount: inventory.testCount }, proposedContract });
      if (isObj(refined)) {
        const candidate = withRetired(refined, checklist.retired); // one that asks for retired art is not valid, and the proposal above stays
        if (validateContract(candidate).ok) proposedContract = candidate;
      }
    } catch {
      // Optional model refinement failure falls back cleanly to deterministic proposal.
    }
  }

  const validation = validateContract(proposedContract);
  if (!validation.ok)
    throw httpError(500, `Proposed production contract failed validation: ${validation.errors.slice(0, 4).join("; ")}`, { errors: validation.errors });

  const detectorResult = runDetectors({
    contract: proposedContract,
    root: projectDir,
    files: scan.files,
    grants: blueprintGrantsOf(proposedContract),
  });
  const obligationAudit = auditObligations({ contract: proposedContract, root: projectDir });

  const baselineDebt = {
    schemaVersion: METHODS_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    projectId: projectId || null,
    totalHits: detectorResult.hits.length,
    blockingHits: detectorResult.blocks.length,
    flaggedHits: detectorResult.flags.length,
    waivedHits: detectorResult.waived.length,
    missingObligations: obligationAudit.filter((o) => o.required && o.state !== "final").length,
    items: detectorResult.hits.map((h) => ({
      key: h.key,
      ruleId: h.ruleId,
      pillarId: h.pillarId || null,
      detector: h.detector,
      tier: h.tier,
      file: h.file,
      line: h.line ?? null,
      detail: h.detail,
      fileHash: safeSha256File(projectDir, h.file),
      inherited: true,
    })),
    waived: detectorResult.waived.map((w) => ({
      key: w.key,
      ruleId: w.ruleId,
      file: w.file,
      line: w.line ?? null,
      predicateId: w.predicateId,
    })),
    obligations: obligationAudit,
  };

  const preservationPlan = buildPreservationPlan({ sourceFiles, testSuites, assetFiles });
  const probedToolchain = toolchain || probeToolchain({ cwd: projectDir });
  const existingContract = existing.revision ? existing : null;
  const repair = existing.status === "approved" ? repairFor({ contract: activeContract, detected, projectDir, files: scan.files, allImages: assetFiles.filter((f) => IMAGE_EXTS.has(extOf(f))), proofScene }) : null;
  const has = (f) => fs.existsSync(path.join(projectDir, f));
  const riskLevel = baselineDebt.blockingHits > 10 ? "high" : baselineDebt.blockingHits > 0 || baselineDebt.missingObligations > 0 ? "medium" : "low";
  const effortSummary = {
    estimatedWave0Launches: Math.min(12, Math.max(2, proposedContract.pillars.length * 4)),
    pillarCount: proposedContract.pillars.length,
    ruleCount: proposedContract.rules.length,
    baselineDebtCount: baselineDebt.totalHits,
    missingObligationCount: baselineDebt.missingObligations,
    preservedSystemsCount: preservationPlan.preservedSystems.length,
    filesToWrite: preservationPlan.filesToCreate,
    riskLevel,
    summary: `Found ${inventory.sourceCount} source file(s), ${inventory.assetCount} asset(s), ${inventory.testCount} test file(s), and ${baselineDebt.totalHits} inherited debt finding(s). Zero files or database rows were modified.`,
  };

  return {
    ok: true,
    readOnly: true,
    projectId: projectId || null,
    projectDir,
    detected,
    inventory,
    proposedContract,
    validation,
    contractHash: hashContract(proposedContract),
    baselineDebt,
    preservationPlan,
    effortSummary,
    toolchain: probedToolchain,
    existingContract,
    checklist: existing.status === "approved" ? { ...checklist, missing: checklist.files.filter((f) => !has(f)) } : null,
    repair,
    proofScene: proofScene && { ok: proofScene.ok, scene: proofScene.scene, source: proofScene.source, mainScene: proofScene.mainScene, detail: proofScene.detail },
  };
}

// ==== Apply — backup first, then the database, then the files ====
/** Create a non-destructive pre-upgrade checkpoint backup (git tree if git repo, else safe in-memory/manifest snapshot). */
async function defaultCreateCheckpoint({ projectDir, projectId }) {
  const snap = await snapshotTree(projectDir);
  if (snap.ok) {
    return {
      ok: true,
      kind: "git_tree",
      checkpointId: `upg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
      tree: snap.tree,
      root: snap.root,
      projectId: projectId || null,
      createdAt: Date.now(),
    };
  }
  if (snap.noGit) {
    const existing = {};
    for (const rel of [EXPORT_FILES.methods, EXPORT_FILES.assets, EXPORT_FILES.readme, BASELINE_FILE]) {
      const abs = path.join(projectDir, rel);
      try {
        if (fs.lstatSync(abs).isFile()) existing[rel] = fs.readFileSync(abs, "utf8");
      } catch { /* absent before upgrade */ }
    }
    return {
      ok: true,
      kind: "pre_upgrade_manifest",
      checkpointId: `upg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
      existingExportsCount: Object.keys(existing).length,
      existingExportsHashes: Object.fromEntries(Object.entries(existing).map(([k, v]) => [k, crypto.createHash("sha256").update(v, "utf8").digest("hex")])),
      projectId: projectId || null,
      createdAt: Date.now(),
    };
  }
  return { ok: false, error: snap.error || "failed to create pre-upgrade checkpoint" };
}

/** Persist the approved contract revision and locked Wave 0 gate in SQLite regardless of which db handle was supplied. */
function persistApprovedContract({ db, projectId, projectDir, proposedContract, approvedBy, expectedRevision, expectedContractHash }) {
  if (!db) throw httpError(409, "SQLite database handle is required to save the authoritative production contract.");
  if (!projectId) throw httpError(400, "projectId is required");

  // Case 1: StateStore instance (preferred path — shares productionGateOf(store))
  if (db.methodStore && typeof db.getProject === "function" && db.getProject(projectId)) {
    const gate = productionGateOf(db);
    // MTH-15: only the checklist differs, so nothing that was proven or allowed is lost
    const now = readExistingContract(db, projectId);
    if (now?.status === "approved") {
      try {
        const done = gate.amendChecklist({ projectId, contract: proposedContract, expectedRevision: expectedRevision ?? now.revision, expectedContractHash: expectedContractHash ?? now.contractHash, source: "methods_upgrade", approvedBy, userInitiated: true });
        if (done.warning) throw httpError(500, done.warning);
        return { rev: db.methodStore.getRevision(projectId, done.revision), exportsWritten: true, checklistOnly: true }; // also when nothing changed: then there is nothing to approve or to lock
      } catch (e) { if (e?.code !== "not_checklist_only") throw e; } // an edited contract file is the user's to decide about, never a reason to approve over it
    }
    const draft = gate.saveDraft({
      projectId,
      contract: proposedContract,
      inputs: { source: "methods_upgrade", approvedBy, upgradedAt: Date.now() },
    });
    const rev = gate.approve({
      projectId,
      revision: draft.revision,
      contractHash: draft.contractHash,
      approvedBy,
      userInitiated: true,
    });
    return { rev, exportsWritten: true };
  }

  // Case 2: methodStore instance or raw node:sqlite DatabaseSync handle
  const ms = typeof db.addRevision === "function" ? db : typeof db.prepare === "function" ? createMethodStore(db) : null;
  if (!ms)
    throw httpError(409, "Unsupported database handle: expected StateStore, methodStore, or SQLite DatabaseSync.");

  const rev = ms.transaction(() => {
    const revision = ms.nextRevision(projectId);
    const full = canonicalContract(proposedContract, { revision });
    const v = validateContract(full);
    if (!v.ok)
      throw httpError(400, `The production contract is not valid: ${v.errors.slice(0, 5).join("; ")}`, { errors: v.errors });
    const rejected = full.pillars.filter((p) => p.methodId && arr(ms.getGate(projectId, p.id)?.details?.rejectedMethods).includes(p.methodId)).map((p) => p.methodId);
    if (rejected.length) throw httpError(409, `These methods were already rejected here: ${rejected.join(", ")}`, { errors: rejected });
    const contractHash = hashContract(full);
    ms.addRevision({
      projectId,
      revision,
      status: "draft",
      inputHash: hashInputs({ source: "methods_upgrade", approvedBy }),
      contractHash,
      contractJson: serializeContract(full),
    });
    ms.approveRevision(projectId, revision, approvedBy);
    for (const p of full.pillars) {
      const prev = ms.getGate(projectId, p.id);
      ms.setGate({
        projectId,
        pillarId: p.id,
        revision,
        state: "locked",
        details: { rejectedMethods: arr(prev?.details?.rejectedMethods) },
      });
    }
    ms.dropGatesExcept(projectId, full.pillars.map((p) => p.id));
    for (const r of full.rules) {
      for (const x of arr(r.exceptions)) {
        const named = isObj(x.scope) && !x.scope.kind;
        if (named && x.grantedBy === "blueprint_approval") {
          ms.addGrant({
            projectId,
            revision,
            ruleId: r.id,
            exceptionId: x.id,
            predicateId: x.predicateId,
            grantedBy: x.grantedBy,
            scope: x.scope,
            expiresOn: [].concat(x.expires),
            ceiling: x.ceiling,
            recordedAs: x.recordedAs,
            reason: "approved with the contract upgrade",
          });
        }
      }
    }
    return ms.getRevision(projectId, revision);
  });

  writeExports(projectDir, rev.contract);
  return { rev, exportsWritten: true };
}

/** Write docs/production/baseline.json atomically and verify containment inside projectDir. */
function writeBaselineFile(projectDir, baselinePayload) {
  const dir = path.join(projectDir, EXPORT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const back = path.relative(fs.realpathSync.native(projectDir), fs.realpathSync.native(dir));
  if (back.startsWith("..") || path.isAbsolute(back))
    throw httpError(400, `${EXPORT_DIR} leads out of the project folder`);
  const abs = path.join(projectDir, BASELINE_FILE);
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try { fs.writeFileSync(tmp, prettyJson(baselinePayload), "utf8"); fs.renameSync(tmp, abs); }
  catch (e) { try { fs.unlinkSync(tmp); } catch { /* the first error counts */ } throw e; }
  return BASELINE_FILE;
}

/**
 * Non-Destructive Checkpointed Upgrade.
 * Refuses unless approvedBy === "user_click". Creates a checkpoint backup FIRST, saves the authoritative revision
 * + locked Wave 0 gate in SQLite, and writes docs/production/methods.json, assets.json, PRODUCTION_METHODS.md,
 * and baseline.json.
 */
export async function applyMethodUpgrade({
  projectDir,
  projectId,
  db,
  proposedContract,
  baselineDebt = null,
  approvedBy = null,
  createCheckpoint = null,
  expectedRevision = null,
  expectedContractHash = null,
} = {}) {
  if (approvedBy !== "user_click") {
    throw httpError(403, "Only an explicit user click (approvedBy: 'user_click') can apply a production methods upgrade.");
  }
  if (typeof projectDir !== "string" || !projectDir.trim() || !fs.existsSync(projectDir)) {
    throw httpError(404, "project folder not found");
  }
  if (!isObj(proposedContract)) {
    throw httpError(400, "proposedContract is required");
  }
  // MTH-15: the click counts for the contract the user looked at. 0 = there was none
  const checkExpected = () => {
    const now = readExistingContract(db, projectId);
    if ((expectedRevision != null && expectedRevision !== (now?.revision ?? 0)) || (expectedContractHash != null && expectedContractHash !== (now?.contractHash ?? "")))
      throw httpError(409, "The contract changed since you looked at it. Run the audit again.", { code: "ERR_REVISION_MISMATCH" });
  };
  checkExpected();
  const preview = withRetired(proposedContract, artChecklistOf(readExistingContract(db, projectId)?.contract).retired);
  const v = validateContract(preview);
  if (!v.ok) {
    throw httpError(400, `The production contract is not valid: ${v.errors.slice(0, 5).join("; ")}`, { errors: v.errors });
  }

  // Step 1: Create non-destructive checkpoint backup BEFORE writing any DB row or file.
  const checkpointFn = typeof createCheckpoint === "function" ? createCheckpoint : defaultCreateCheckpoint;
  const checkpoint = await checkpointFn({ projectDir, projectId, reason: "production_methods_upgrade" });
  if (!checkpoint || checkpoint.ok === false) {
    throw httpError(409, `Upgrade aborted: checkpoint backup failed (${checkpoint?.error || "unknown error"}).`);
  }

  // Step 2: Persist authoritative revision + locked Wave 0 gate in SQLite + write methods.json, assets.json, PRODUCTION_METHODS.md.
  checkExpected(); // the backup took a moment
  const { rev, checklistOnly = false } = persistApprovedContract({
    db,
    expectedRevision,
    expectedContractHash,
    projectId,
    projectDir,
    proposedContract: preview,
    approvedBy,
  });

  // Ensure exports exist on disk even if store project path differed from projectDir.
  if (checkExportDrift(projectDir, rev).reason === "policy_export_missing") {
    writeExports(projectDir, rev.contract);
  }

  // Step 3: Write baseline.json so inherited debt is tracked separately from new regressions.
  const baselinePayload = {
    schemaVersion: METHODS_SCHEMA_VERSION,
    revision: rev.revision,
    contractHash: rev.contractHash,
    projectId,
    capturedAt: baselineDebt?.capturedAt || new Date().toISOString(),
    totalHits: arr(baselineDebt?.items).length,
    blockingHits: arr(baselineDebt?.items).filter((i) => i.tier === "block").length,
    flaggedHits: arr(baselineDebt?.items).filter((i) => i.tier === "flag").length,
    missingObligations: arr(baselineDebt?.obligations).filter((o) => o.required !== false && o.state !== "final").length,
    items: arr(baselineDebt?.items),
    obligations: arr(baselineDebt?.obligations),
  };
  writeBaselineFile(projectDir, baselinePayload);

  const driftCheck = checkExportDrift(projectDir, rev);
  if (!driftCheck.ok) {
    throw httpError(500, `Export hash verification failed after upgrade (${driftCheck.reason || "drift"}).`);
  }

  return {
    ok: true,
    projectId,
    revision: rev.revision,
    contractHash: rev.contractHash,
    checkpoint,
    gateState: checklistOnly ? "kept" : "locked",
    filesWritten: [EXPORT_FILES.methods, EXPORT_FILES.assets, EXPORT_FILES.readme, BASELINE_FILE],
    driftCheck,
    baselineDebt: baselinePayload,
  };
}

// ==== Routes — audit and upgrade ====
/** Read a bounded JSON request body when deps.readBody is not supplied. */
function defaultReadBody(req, maxBytes = MAX_UPGRADE_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        reject(httpError(413, "request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try { resolve(JSON.parse(raw)); } catch { reject(httpError(400, "invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

function defaultSend(res, status, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

/**
 * Self-contained route helper exposing:
 *   POST /api/projects/:id/methods/audit   (strictly read-only)
 *   POST /api/projects/:id/methods/upgrade (explicit user-confirmed apply)
 *
 * Works with Express-like route registries (`routes.post(...)`), route arrays, or direct delegation from `v2_routes.mjs`.
 */
export function registerMethodsUpgradeRoutes(routes, deps = {}) {
  const {
    store = null,
    db = null,
    readBody = defaultReadBody,
    send = defaultSend,
    toolchain = null,
    askModel = null,
    createCheckpoint = null,
    onUpgraded = null,
  } = deps;

  const resolveProject = (projectId) => {
    const p = store?.getProject?.(projectId) || null;
    if (!p) throw httpError(404, "unknown project");
    return p;
  };

  async function handleAudit(req, res, projectId) {
    const project = resolveProject(projectId);
    await readBody(req, 64 * 1024);
    const result = await auditProjectMethods({
      projectDir: project.path,
      projectId: project.id,
      db: db || store,
      toolchain,
      askModel,
    });
    send(res, 200, result);
    return true;
  }

  /**
   * MTH-15, the Retire, Bring Back and Remove Missing Files buttons. Without approvedBy it only says what would happen; with it the user's click
   * changes the checklist. body: { retire, bringBack, removeMissing, expectedRevision, expectedContractHash, planHash, approvedBy }
   */
  async function handleChecklist(req, res, projectId) {
    const project = resolveProject(projectId);
    const body = (await readBody(req, 256 * 1024)) || {};
    const now = readExistingContract(db || store, project.id);
    if (now?.status !== "approved") throw httpError(409, "There is no approved production contract yet.", { code: "contract_not_approved" });
    if (body.expectedRevision !== now.revision || body.expectedContractHash !== now.contractHash) throw httpError(409, "The contract changed since you looked at it. Run the audit again.", { code: "ERR_REVISION_MISMATCH" });
    const remove = body.removeMissing === true ? artChecklistOf(now.contract).files.filter((f) => !fs.existsSync(path.join(project.path, f))) : [];
    const { contract, ...plan } = planArtWish({ projectDir: project.path, contract: now.contract, wish: { retire: body.retire ?? [], bring_back: body.bringBack ?? [], remove } });
    const click = body.approvedBy === "user_click";
    // the click is for the result on the screen: when the files moved on since, the page shows the new one first
    if (click && hashInputs(plan.state) !== body.planHash) throw httpError(409, "The result changed since you looked at it. Check it again.", { code: "ERR_PLAN_CHANGED" });
    const result = click ? productionGateOf(store).amendChecklist({ projectId: project.id, contract, expectedRevision: now.revision, expectedContractHash: now.contractHash, source: "audit", userInitiated: true }) : null;
    if (result?.changed) { try { onUpgraded?.(project.id); } catch { /* an open window reads it again later */ } }
    send(res, 200, { ok: true, applied: Boolean(result?.changed), plan, planHash: hashInputs(plan.state), ...(result ? { result } : {}) });
    return true;
  }

  async function handleUpgrade(req, res, projectId) {
    const project = resolveProject(projectId);
    const body = await readBody(req, MAX_UPGRADE_BODY_BYTES);
    if (body?.approvedBy !== "user_click")
      throw httpError(403, "Only an explicit user click (approvedBy: 'user_click') can apply a production methods upgrade.");
    const result = await applyMethodUpgrade({
      projectDir: project.path,
      projectId: project.id,
      db: db || store,
      proposedContract: body?.proposedContract,
      baselineDebt: body?.baselineDebt || null,
      approvedBy: body?.approvedBy,
      expectedRevision: body?.expectedRevision ?? null,
      expectedContractHash: body?.expectedContractHash ?? null,
      createCheckpoint,
    });
    try { onUpgraded?.(project.id); } catch { /* the upgrade is done; an open window reads it again later */ }
    send(res, 200, result);
    return true;
  }

  async function handle(req, res, url) {
    if (req.method !== "POST") return false;
    const pathname = typeof url === "string" ? url : url?.pathname || "";
    const m = METHODS_UPGRADE_PATH.exec(pathname);
    if (!m) return false;
    try {
      const [, projectId, action] = m;
      return action === "audit" ? await handleAudit(req, res, projectId) : action === "checklist" ? await handleChecklist(req, res, projectId) : await handleUpgrade(req, res, projectId);
    } catch (e) {
      const status = [400, 401, 403, 404, 409, 413, 415].includes(e?.status) ? e.status : 500;
      if (!res.headersSent)
        send(res, status, { error: String(e?.message || e).split("\n")[0].slice(0, 500), ...(e?.code ? { code: String(e.code) } : {}), ...(e?.errors ? { errors: e.errors } : {}) });
      return true;
    }
  }

  if (routes && typeof routes.post === "function") {
    routes.post("/api/projects/:id/methods/audit", (req, res) => handleAudit(req, res, req.params?.id));
    routes.post("/api/projects/:id/methods/checklist", (req, res) => handleChecklist(req, res, req.params?.id));
    routes.post("/api/projects/:id/methods/upgrade", (req, res) => handleUpgrade(req, res, req.params?.id));
  } else if (Array.isArray(routes)) {
    routes.push({ method: "POST", pattern: METHODS_UPGRADE_PATH, handle });
  } else if (typeof routes === "function") {
    routes({ method: "POST", pattern: METHODS_UPGRADE_PATH, handle });
  }

  return { path: METHODS_UPGRADE_PATH, handle };
}
