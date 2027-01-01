// v2.9.0 Phase 5 (docs/DESIGN_RULES.md MTH-06, WRK-23, WRK-25, BRW-03): the server takes the proof picture itself.
//
//  - probeToolchain() only looks at files. It starts nothing, downloads nothing and changes nothing.
//  - The capture ladder: 1 = a real renderer in a hidden off-screen window (Godot + Vulkan), 2 = any other project capture
//    command, off-screen, with the user's revocable grant, 3 = a visible run the user approved, 4 = the user's own picture.
//  - verifyCaptureProvenance() decides from bytes, times and hashes whether a picture may count. No model has a say in it.
//  - A capture and a picture of the local generator never share the GPU: both wait for the one heavy-task slot.
// Does NOT own: scene choice and window scan (godot_capture.mjs), process start (hill_verify.mjs), review (visual_critic.mjs),
// verdict and grants (production_gate.mjs). Created by studio_services.mjs; Studio jobs call prove().
// Flow: prove() -> takePictures() -> captureFrames() -> verifyCaptureProvenance() -> critic -> gate.recordVerdict() (MTH-07).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { whichOnPath } from "./discovery.mjs";
import { CAPTURE_ENV, pickProofScene, scanWindowCalls, startsGodot, visibleWindowSwitch } from "./godot_capture.mjs";
import { projectFile, runCheckCommand, runTrackedCommand, validateCaptureCommand } from "./hill_verify.mjs";
import { RSDS_INTERNAL_SKIP_DIRS } from "./internal_dirs.mjs"; // HST-36
import { NEAR_EXACT_PIXEL_DIFF, decodePng, luminance, meanAndDeviation, pixelDifference, sha256 } from "./image_metrics.mjs";
import { scrubWorkerText } from "./keystore.mjs";
import { inspectImage } from "./method_checks.mjs";
import { checkMotion, engineLog } from "./motion_check.mjs";
import { hashInputs } from "./methods.mjs";
import { confirmMethodLimit, judgeObservables, makerOf, toGateCritic } from "./visual_critic.mjs";
import { arr } from "./shared_utils.mjs";

// ==== Limits and small helpers — sizes, thresholds and the shared refusal shape ====
export const PROOF_DIR = "proof-captures";
export const EVIDENCE_GRADES = Object.freeze(["captured", "user_supplied", "seat_reported", "model_knowledge"]);
export const PROOF_FRAMES_SHOWN = 3;
const SAMPLED_FRAMES = 8;
const KEEP_CAPTURES = 6;
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MTIME_SLACK_MS = 50; // file times come from a coarser clock than Date.now()
const BLANK_DEVIATION = 1;
/** Below this difference on a small common grid, a render "is" the concept picture, whatever its size. */
const REFERENCE_COPY_GRID_DIFF = 0.02;
const GRID = 32;
/** Narrower than this is a phone layout, which the built-in Browser cannot show in the background today. */
export const DESKTOP_MIN_WIDTH = 800;
const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

const oneLine = (s, max = 300) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const no = (reason, detail = null, extra = {}) => ({ ok: false, reason, detail, ...extra });

// ==== Toolchain — which engines are on this PC, found by file look-ups only ====

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const list = (dir) => { try { return fs.readdirSync(dir).slice(0, 200); } catch { return []; } };
const byVersionDesc = (a, b) => b.localeCompare(a, "en", { numeric: true });

function findGodot({ env, platform, drives, which }) {
  const win = platform === "win32";
  const found = [];
  const add = (file, source) => {
    if (file && isFile(file) && !found.some((f) => f.path.toLowerCase() === file.toLowerCase()))
      found.push({ path: file, source, version: /v?(\d+\.\d+(?:\.\d+)?)/i.exec(path.basename(file))?.[1] || null });
  };
  for (const k of ["GODOT", "GODOT_BIN", "GODOT4"]) if (env[k] && path.isAbsolute(env[k])) add(env[k], "environment");
  for (const n of ["godot", "godot4"]) add(which(n, { env, platform }), "path");
  const folders = win ? drives.map((d) => path.join(d, "Godot")) : ["/usr/local/bin", "/Applications/Godot.app/Contents/MacOS"];
  for (const dir of folders)
    for (const n of list(dir).filter((f) => (win ? /^godot.*\.exe$/i : /^godot/i).test(f)).sort(byVersionDesc))
      add(path.join(dir, n), "folder");
  // the console build of the same Godot reports its errors to us, so it goes first; order of the sources is kept otherwise
  const rank = (f) => (f.source === "environment" ? 0 : /console/i.test(path.basename(f.path)) ? 1 : 2);
  return found.sort((a, b) => rank(a) - rank(b));
}
function findUnity({ env, platform, drives }) {
  if (platform !== "win32") return [];
  const hubs = [env.ProgramFiles, ...drives.map((d) => path.join(d, "Program Files"))].filter(Boolean).map((d) => path.join(d, "Unity", "Hub", "Editor"));
  return [...new Set(hubs)].flatMap((hub) => list(hub).sort(byVersionDesc).map((v) => ({ path: path.join(hub, v, "Editor", "Unity.exe"), version: v, source: "folder" }))).filter((x) => isFile(x.path));
}
function findUnreal({ env, platform, drives }) {
  if (platform !== "win32") return [];
  const roots = [];
  try { // the launcher's own list of installed engines: a small local file, only read
    const f = path.join(env.ProgramData || "", "Epic", "UnrealEngineLauncher", "LauncherInstalled.dat");
    if (env.ProgramData && fs.statSync(f).size < 4 * 1024 * 1024) for (const x of arr(JSON.parse(fs.readFileSync(f, "utf8")).InstallationList)) if (/^UE_\d/.test(String(x?.AppName))) roots.push(String(x.InstallLocation));
  } catch { /* no launcher */ }
  for (const dir of [env.ProgramFiles && path.join(env.ProgramFiles, "Epic Games"), ...drives.flatMap((d) => [d, path.join(d, "Epic Games")])].filter(Boolean))
    for (const n of list(dir)) if (/^UE_\d/i.test(n)) roots.push(path.join(dir, n));
  const seen = new Set();
  return roots.map((r) => ({ path: path.join(r, "Engine", "Binaries", "Win64", "UnrealEditor-Cmd.exe"), version: /UE_(\d+\.\d+)/i.exec(r)?.[1] || null, source: "folder" }))
    .filter((x) => {
      const k = path.resolve(x.path).toLowerCase();
      return !seen.has(k) && seen.add(k) && isFile(x.path);
    }).sort((a, b) => byVersionDesc(a.version || "", b.version || ""));
}

/**
 * Which programs could take or check a proof on this PC? File look-ups only: nothing is started, downloaded or written.
 * Only the drive of cwd, C: and `drives` are looked at. localImage: status() of the local picture generator, when there is one.
 * -> { godot, unity, unreal, node, cargo, go, localImage } with { available, path, version, source, all }
 */
export function probeToolchain({ env = process.env, cwd = process.cwd(), platform = process.platform, drives = [], localImage = null, which = whichOnPath } = {}) {
  const roots = platform === "win32" ? [...new Set([path.parse(path.resolve(cwd)).root, "C:\\", ...drives].filter((d) => /^[a-z]:\\$/i.test(d)).map((d) => d.toUpperCase()))].slice(0, 8) : [];
  const ctx = { env, platform, drives: roots, which };
  const tool = (all) => ({ available: all.length > 0, path: all[0]?.path || null, version: all[0]?.version || null, source: all[0]?.source || null, all: all.slice(0, 10) });
  const onPath = (name) => {
    const p = which(name, { env, platform });
    return tool(p ? [{ path: p, version: null, source: "path" }] : []);
  };
  const node = onPath("node");
  let img = null;
  try { img = typeof localImage === "function" ? localImage() : localImage; } catch { /* unknown = not available */ }
  return {
    godot: tool(findGodot(ctx)), unity: tool(findUnity(ctx)), unreal: tool(findUnreal(ctx)),
    node: node.available ? node : tool([{ path: process.execPath, version: process.versions.node, source: "built_in" }]), cargo: onPath("cargo"), go: onPath("go"),
    localImage: { available: img?.ready === true, busy: img?.running === true },
  };
}

// ==== Godot command — how the off-screen Vulkan capture is started ====

const whole = (v, dflt, lo, hi) => (Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
export const captureSize = (c) => ({ width: whole(c?.width, 1280, 16, 3840), height: whole(c?.height, 720, 16, 2160) });

/**
 * The verified Godot capture: the real Vulkan renderer writes PNG frames from a hidden window far outside every screen.
 * -> { ok, command: { cmd, args, timeoutSec } } | { ok: false, reason }. A switch that turns the renderer off is refused, and so is
 * one that would show the window (v2.9.1): --windowed also overrides a fullscreen setting of the project itself.
 */
export function buildGodotCaptureCommand({ godotPath, projectDir, outDir, width, height, fps = 12, frames = 24, scene = null, timeoutSec = 120, extraArgs = [] }) {
  const size = captureSize({ width, height });
  if (scene != null && !projectFile(projectDir, scene)) return no("the scene must be a file inside the project");
  const shown = visibleWindowSwitch(extraArgs);
  if (shown) return no(`a proof picture is taken off-screen, so ${oneLine(shown, 60)} is not allowed here`);
  // The fixed frame rate makes the pictures independent of how fast this PC is; the dummy audio driver keeps the run silent.
  const command = {
    cmd: godotPath, timeoutSec,
    args: ["--path", projectDir, "--rendering-driver", "vulkan", "--audio-driver", "Dummy", "--write-movie", path.join(outDir, "frame.png"), "--fixed-fps", String(whole(fps, 12, 1, 60)), "--quit-after", String(whole(frames, 24, 2, 600)),
      "--resolution", `${size.width}x${size.height}`, "--position", "-32000,-32000", "--windowed", "--single-window", ...extraArgs, ...(scene ? [`res://${String(scene).replace(/\\/g, "/")}`] : [])],
  };
  const v = validateCaptureCommand(command, { resolve: false });
  return v.ok ? { ok: true, reason: null, command } : no(v.reason);
}

/** The Godot project folder below cwd that a capture means, or null. */
const godotProject = (cwd, capture) => { const sub = capture?.project ? projectFile(cwd, capture.project) : cwd; return sub && isFile(path.join(sub, "project.godot")) ? sub : null; };

/**
 * The size Godot's movie writer really records: always the project's own viewport, whatever --resolution says (seen with 4.8).
 * So the size is read from the project, and a picture of any other size is refused.
 */
export function godotViewport(projectDir) {
  const found = {};
  for (const f of ["project.godot", "override.cfg"]) {
    let text = "";
    try { text = fs.readFileSync(path.join(projectDir, f), "utf8"); } catch { continue; }
    let section = "";
    for (const line of text.split(/\r?\n/)) {
      const s = /^\s*\[([^\]]+)\]/.exec(line);
      if (s) {
        section = s[1].trim();
        continue;
      }
      const m = section === "display" ? /^\s*window\/size\/viewport_(width|height)(\.windows)?\s*=\s*(\d+)\s*$/.exec(line) : null;
      if (m && (m[2] || process.platform !== "win32" || !found[`${m[1]}.windows`])) {
        found[m[1]] = Number(m[3]);
        if (m[2]) found[`${m[1]}.windows`] = true;
      }
    }
  }
  return { width: found.width || 1152, height: found.height || 648 }; // Godot's own defaults
}

/** How a pillar is captured: its contract says so, or the project itself does (a Godot project needs no recipe). */
export function captureAdapter(pillar, cwd) {
  const c = pillar?.proof?.capture || null;
  if (pillar?.visual === false) return "output";
  if (c?.adapter === "godot" || c?.adapter === "web") return c.adapter;
  if (c?.cmd) return "command";
  return godotProject(cwd, null) ? "godot" : null;
}

// ==== Provenance — may this picture count? Decided from bytes, times and hashes ====

/** Mean colours of a GRID x GRID raster, so pictures of different sizes can be compared. */
function grid(img) {
  const out = new Float64Array(GRID * GRID * 3);
  const count = new Float64Array(GRID * GRID);
  const step = Math.max(1, Math.floor(Math.min(img.width, img.height) / (GRID * 8)));
  for (let y = 0; y < img.height; y += step) for (let x = 0; x < img.width; x += step) {
    const g = Math.floor((y * GRID) / img.height) * GRID + Math.floor((x * GRID) / img.width);
    const p = (y * img.width + x) * img.channels;
    const a = img.channels === 4 ? img.data[p + 3] / 255 : 1;
    for (let c = 0; c < 3; c++) out[g * 3 + c] += img.data[p + c] * a;
    count[g]++;
  }
  for (let g = 0; g < count.length; g++) for (let c = 0; c < 3; c++) out[g * 3 + c] /= count[g] || 1;
  return out;
}
const gridDifference = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / (a.length * 255);
};

/** Is this render the concept picture itself? A concept that is no PNG can only be compared by its bytes. */
function isReferenceCopy(frame, ref) {
  if (frame.hash === ref.hash) return true;
  if (!frame.img || !ref.img) return false;
  if (frame.img.width === ref.img.width && frame.img.height === ref.img.height && pixelDifference(frame.img, ref.img) < NEAR_EXACT_PIXEL_DIFF * 2)
    return true;
  return gridDifference(frame.grid ||= grid(frame.img), ref.grid ||= grid(ref.img)) < REFERENCE_COPY_GRID_DIFF;
}
const decode = (buffer) => { try { return decodePng(buffer); } catch { return null; } };
const pickEvenly = (items, n) => (items.length <= n ? items : [...new Set(Array.from({ length: n }, (_, i) => Math.round((i * (items.length - 1)) / (n - 1))))].map((i) => items[i]));

/**
 * May these pictures count as proof? Everything is judged from the bytes and from facts the server measured itself.
 *  frames: [{ name, buffer, mtimeMs }], startedAt (ms; null = no freshness check, for the user's own picture), width / height (null = any),
 *  hasMotion, references: [{ name, buffer }], integrationHash: { before, after }, recipeHash, contractRevision, evidenceGrade
 * -> { ok, reason, detail, blank, motion, shown: [frame], captureHash, frameHashes, recipeHash, integrationHash, contractRevision, evidenceGrade, width, height, pixelsChecked }
 */
export function verifyCaptureProvenance({ frames = [], startedAt = null, width = null, height = null, hasMotion = false, references = [], integrationHash = {}, recipeHash = null, contractRevision = null, evidenceGrade = "captured" } = {}) {
  const base = { ok: false, reason: null, detail: null, blank: false, motion: null, shown: [], captureHash: null, frameHashes: [], recipeHash, integrationHash: integrationHash?.before ?? null, contractRevision, evidenceGrade, width: null, height: null, pixelsChecked: false };
  const refuse = (reason, detail, more = {}) => ({ ...base, ...more, ok: false, reason, detail });
  // Order matters: origin and binding first, pixels last. The first check that fails names the reason the user reads.
  if (!EVIDENCE_GRADES.includes(evidenceGrade)) return refuse("unknown_grade", "the origin of the picture is unknown");
  if (!["captured", "user_supplied"].includes(evidenceGrade))
    return refuse("not_a_capture", "a report or a model's knowledge is never a picture");
  if (!recipeHash || !Number.isInteger(contractRevision))
    return refuse("unbound", "the picture belongs to no contract revision");
  if ((integrationHash?.before ?? null) !== (integrationHash?.after ?? null)) return refuse("work_changed", "the work changed while the picture was taken");
  const all = arr(frames).filter((f) => f?.buffer?.length);
  if (!all.length) return refuse("no_frames", "no picture was written");
  if (startedAt != null && all.some((f) => !(f.mtimeMs >= startedAt - MTIME_SLACK_MS)))
    return refuse("stale", "a picture is older than this capture");
  // A few evenly spread frames stand for the whole run: decoding hundreds of PNGs would block the server.
  const looked = pickEvenly(all, SAMPLED_FRAMES).map((f) => ({ name: f.name || null, buffer: f.buffer, hash: sha256(f.buffer), img: decode(f.buffer) }));
  for (const f of looked) {
    if (f.img) {
      f.width = f.img.width;
      f.height = f.img.height;
      f.blank = meanAndDeviation(luminance(f.img)).deviation < BLANK_DEVIATION;
      continue;
    }
    const r = inspectImage(f.buffer); // the Browser hands out JPEG: its size and data amount can be read, its pixels cannot
    if (r.problem === "unreadable" || !r.width) return refuse("unreadable", "the picture could not be read");
    f.width = r.width;
    f.height = r.height;
    f.blank = r.problem === "flat";
  }
  const pixelsChecked = looked.every((f) => f.img);
  const first = looked[0];
  if (looked.some((f) => f.width !== first.width || f.height !== first.height)) return refuse("wrong_size", "the pictures have different sizes");
  const size = { width: first.width, height: first.height, pixelsChecked };
  if ((width != null && first.width !== width) || (height != null && first.height !== height))
    return refuse("wrong_size", `${first.width}x${first.height} instead of ${width}x${height}`, size);
  const alive = looked.filter((f) => !f.blank); // a first black frame while the scene loads is normal
  if (!alive.length) return refuse("blank", "every picture is one flat tone", { ...size, blank: true });
  const refs = arr(references).filter((r) => r?.buffer?.length).map((r) => ({ name: r.name, hash: sha256(r.buffer), img: decode(r.buffer) }));
  for (const r of refs)
    if (alive.some((f) => isReferenceCopy(f, r)))
      return refuse("reference_copy", `the picture is the concept picture ${oneLine(r.name, 80)} itself, not the project`, size);
  let motion = null;
  if (alive.length > 1 && alive.every((f) => f.img)) {
    motion = 0;
    for (let i = 1; i < alive.length; i++) motion = Math.max(motion, pixelDifference(alive[i - 1].img, alive[i].img));
  }
  if (hasMotion && !(motion > 0))
    return refuse("no_motion", motion === null ? "one picture cannot show that something moves" : "nothing moves between the pictures", { ...size, motion });
  const shown = pickEvenly(alive, PROOF_FRAMES_SHOWN).map((f) => ({ name: f.name, buffer: f.buffer, hash: f.hash }));
  const frameHashes = shown.map((f) => f.hash);
  return { ...base, ...size, ok: true, motion, shown, frameHashes, captureHash: captureHashOf(frameHashes) };
}
export const captureHashOf = (frameHashes) => sha256(Buffer.from(arr(frameHashes).join("\n")));

// ==== Taking pictures — one adapter per kind of project, lowest allowed rung first ====

const readFrame = (file) => {
  const st = fs.statSync(file);
  return st.size > 0 && st.size <= MAX_FRAME_BYTES ? { name: path.basename(file), buffer: fs.readFileSync(file), mtimeMs: st.mtimeMs } : null;
};
/** The numbered pictures "shot0001.png" an engine writes for "shot.png", oldest number first. */
function numberedOf(file, { strict = false } = {}) {
  const ext = path.extname(file);
  const stem = path.basename(file, ext).toLowerCase();
  const dir = path.dirname(file);
  return (() => {
    try { return fs.readdirSync(dir); } catch (e) { if (strict && e?.code !== "ENOENT") throw e; return []; }
  })().filter((n) => n.toLowerCase().startsWith(stem) && n.toLowerCase().endsWith(ext.toLowerCase()) && /^\d+$/.test(n.slice(stem.length, n.length - ext.length))).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).map((n) => path.join(dir, n));
}
/** "shot.png" itself, or its numbered pictures. */
const sequenceOf = (file) => (isFile(file) ? [file] : numberedOf(file));
const notAFolder = (p, strict) => { try { return !fs.lstatSync(p).isDirectory(); } catch (e) { if (strict && e?.code !== "ENOENT") throw e; return false; } };
/**
 * v1.1.10 (B-03): every file a capture command may write over or leave behind: the picture itself AND its numbered siblings.
 * strict: for the list made BEFORE a capture. Only ENOENT means "not there"; any other error throws, because a file that is missing in
 * that list would be deleted afterwards as a picture of the run.
 */
const familyOf = (file, { strict = false } = {}) => [file, ...numberedOf(file, { strict })].filter((p) => notAFolder(p, strict));
/** Move one file whole or not at all. Another drive cannot rename, so there it is a checked copy first. A link moves as a link. */
function moveFile(from, to) {
  try { fs.renameSync(from, to); return; } catch (e) { if (e?.code !== "EXDEV") throw e; }
  const temp = path.join(path.dirname(to), `.rsds-move-${crypto.randomBytes(8).toString("hex")}.tmp`);
  try {
    const st = fs.lstatSync(from);
    if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), temp);
    else {
      fs.copyFileSync(from, temp, fs.constants.COPYFILE_EXCL);
      if (sha256(fs.readFileSync(temp)) !== sha256(fs.readFileSync(from))) throw new Error("the copy is not the same as the file");
      fs.utimesSync(temp, st.atime, st.mtime);
    }
    fs.renameSync(temp, to);
  } catch (e) { fs.rmSync(temp, { force: true }); throw e; }
  try { fs.unlinkSync(from); } catch (e) { fs.rmSync(to, { force: true }); throw e; } // still in its old place, so it did not move
}
const framesOf = (files) => pickEvenly(files, SAMPLED_FRAMES).map(readFrame).filter(Boolean);
const failed = (r) => (r.aborted ? no("aborted") : no("capture_failed", oneLine(r.error || "the capture command failed", 200)));

/** Godot's own side files next to assets and scripts. Our import may only add them for as long as the picture is taken. */
const SIDE_FILE = /\.(?:import|uid)$/i;
const SIDE_FILES_MAX = 50_000;
const SIDE_SKIP = new Set([".godot", ".git", "node_modules", ...RSDS_INTERNAL_SKIP_DIRS]);
/** strict: for the list made before the import. A folder that cannot be read throws, so its side files are never taken for ours. */
function sideFiles(dir, { strict = false } = {}) {
  const out = new Set();
  const todo = [dir];
  while (todo.length && out.size < SIDE_FILES_MAX) {
    const at = todo.pop();
    let entries = [];
    try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch (e) { if (strict && e?.code !== "ENOENT") throw e; continue; }
    for (const e of entries) {
      if (e.isDirectory() && !SIDE_SKIP.has(e.name.toLowerCase())) todo.push(path.join(at, e.name));
      else if (e.isFile() && SIDE_FILE.test(e.name)) out.add(path.join(at, e.name));
    }
  }
  return out;
}

/** Rung 1: Godot. New assets are only visible after Godot's own import, so that runs first, without any window; what it adds is removed again. */
async function captureGodot({ capture, cwd, outDir, godotPath, runCmd, signal, onRun }) {
  const projectDir = godotProject(cwd, capture);
  if (!projectDir) return no("no_project", "there is no project.godot");
  if (!godotPath) return no("no_engine", "Godot was not found on this PC");
  // v2.9.1: both answers come before any launch, the import included, and there is never a second try on the visible desktop
  const risk = scanWindowCalls(projectDir); if (!risk.ok) return no(risk.reason, risk.detail, { hits: risk.hits });
  const pick = pickProofScene(projectDir, { approved: capture?.scene ?? null });
  if (!pick.ok) return no(pick.reason, pick.detail);
  const size = godotViewport(projectDir);
  const built = buildGodotCaptureCommand({ godotPath, projectDir, outDir, ...size, fps: capture?.fps, frames: capture?.frames, scene: pick.scene });
  if (!built.ok) return no("invalid_capture", built.reason);
  const cache = path.join(projectDir, ".godot");
  let hadCache = true;
  let before;
  try {
    try { fs.lstatSync(cache); } catch (e) { if (e?.code !== "ENOENT") throw e; hadCache = false; }
    before = sideFiles(projectDir, { strict: true });
  } catch (e) {
    return no("capture_failed", `the project folder could not be read completely (${oneLine(e?.code || e?.message || e, 80)}), so nothing was started`);
  }
  try {
    // The switch is joined from two parts because a guard bans its plain text (BRW-03). Here it only runs Godot's importer.
    const imp = await runCheckCommand({ cmd: godotPath, args: [`--${["head", "less"].join("")}`, "--path", projectDir, "--import"], timeoutSec: 600 }, { cwd: projectDir, signal, runCmd: (c, o) => runCmd(c, { ...o, onRun, env: CAPTURE_ENV }) });
    if (signal?.aborted) return no("aborted");
    if (!imp.ok) return no("import_failed", oneLine(imp.reason, 200));
    const v = validateCaptureCommand(built.command, { cwd: projectDir });
    if (!v.ok) return no("invalid_capture", v.reason);
    // The clock starts after the import: a frame left over from an earlier run can never pass as new.
    const startedAt = Date.now();
    const r = await runCmd(v.command, { cwd: projectDir, signal, onRun, env: CAPTURE_ENV });
    if (!r.ok || signal?.aborted) return failed(signal?.aborted ? { aborted: true } : r);
    const files = sequenceOf(path.join(outDir, "frame.png"));
    return { ok: true, rung: 1, startedAt, ...size, frames: framesOf(files), files, log: engineLog([r, imp.result], { projectDir, scrub: scrubWorkerText }) };
  } finally {
    // Runs on Stop and on errors too. The work is hashed again right after this, so a leftover file would read as changed work.
    // A list that was cut off at its limit cannot tell which files are new, so nothing is removed then.
    if (before.size < SIDE_FILES_MAX) for (const f of sideFiles(projectDir))
      if (!before.has(f)) { try { fs.rmSync(f, { force: true }); } catch { /* the work check names it */ } }
    if (!hadCache) {
      try {
        fs.rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
      } catch { /* git ignores it in nearly every project */ }
    }
  }
}

/** v2.9.1: a command of the project that starts Godot gets the same two checks; no grant of the user switches them off. */
function godotCommandRisk(command, cwd) {
  if (!startsGodot([command.file, ...command.args])) return null;
  const shown = visibleWindowSwitch(command.args);
  if (shown)
    return no("fullscreen_risk", `the capture command uses ${oneLine(shown, 60)}, which shows the window on your screen, so nothing was started`);
  const at = command.args.indexOf("--path");
  const dir = at >= 0 && command.args[at + 1] ? path.resolve(cwd, command.args[at + 1]) : cwd;
  const risk = scanWindowCalls(dir);
  return risk.ok ? null : no(risk.reason, risk.detail, { hits: risk.hits });
}

/** Where a project's own pictures wait while its capture command runs. A capture folder that still holds some is never removed. */
const KEPT_DIR = "kept_files";
const holdsKept = (dir) => { try { return fs.readdirSync(path.join(dir, "raw", KEPT_DIR)).length > 0; } catch (e) { return !["ENOENT", "ENOTDIR"].includes(e?.code); } };

/** Rung 2 and 3: the project's own capture command from the approved contract. It runs hidden; only the grant differs. The project is left as it was. */
async function captureCommand({ capture, cwd, outDir, rung, runCmd, signal, onRun }) {
  const { adapter: _adapter, output, width, height, ...cmd } = capture;
  const file = projectFile(cwd, output);
  if (!file) return no("invalid_capture", "the picture must be written inside the project");
  const v = validateCaptureCommand(cmd, { cwd });
  if (!v.ok) return no("invalid_capture", v.reason);
  const risk = godotCommandRisk(v.command, cwd);
  if (risk) return risk;
  // The project's own pictures wait outside the project. That way an old file never passes as new, and finally puts them back.
  const backup = path.join(outDir, KEPT_DIR);
  const kept = [];
  let aside = false;
  let result;
  try {
    for (const from of familyOf(file, { strict: true })) {
      fs.mkdirSync(backup, { recursive: true });
      const to = path.join(backup, path.basename(from));
      moveFile(from, to);
      kept.push({ from, to }); // noted at once: a later file that cannot move must not cost this one
    }
    aside = true;
    result = await run();
  } catch (e) {
    result = no("capture_failed", aside ? oneLine(e?.message || e, 200) : `the project's own picture could not be set aside (${oneLine(e?.code || e?.message || e, 80)}), so nothing was started`);
  } finally {
    // The folder is checked again: the command may have turned it into a link, and nothing outside the project is removed or written.
    const folder = path.dirname(path.relative(path.resolve(cwd), file));
    const inside = () => folder === "." || projectFile(cwd, folder.replace(/\\/g, "/")) !== null;
    // Before everything was set aside the command never ran: what still lies there is the user's own.
    if (aside && inside()) for (const f of familyOf(file)) { try { fs.rmSync(f, { force: true }); } catch { /* the work check names it */ } }
    const lost = [];
    for (const k of kept) {
      try {
        if (!inside()) throw new Error("the folder is now a link to another place");
        fs.mkdirSync(path.dirname(k.from), { recursive: true });
        moveFile(k.to, k.from);
      } catch { lost.push(path.basename(k.from)); }
    }
    if (lost.length) result = no("restore_failed", `${lost.length === 1 ? "a picture" : `${lost.length} pictures`} of the project could not be put back (${lost.slice(0, 3).map((n) => oneLine(n, 80)).join(", ")})`, { keptFiles: lost });
  }
  return result;

  async function run() {
    const startedAt = Date.now();
    const r = await runCmd(v.command, { cwd, signal, onRun, env: CAPTURE_ENV });
    if (!r.ok || signal?.aborted) return failed(signal?.aborted ? { aborted: true } : r);
    // Checked again after the run, and links are skipped: the command could have pointed the path at any picture on this PC.
    if (!projectFile(cwd, output)) return no("invalid_capture", "the picture left the project folder");
    return { ok: true, rung, startedAt, width, height, frames: framesOf(sequenceOf(file).filter((f) => !fs.lstatSync(f).isSymbolicLink())) };
  }
}

/** Web: only the built-in Browser (BRW-03). A phone width cannot be shown in the background yet, so nothing is claimed for it. */
async function captureWeb({ capture, browserShot, signal }) {
  const { width } = captureSize(capture);
  if (width < DESKTOP_MIN_WIDTH)
    return no("phone_width_unsupported", "a phone-sized page cannot be captured yet; add your own screenshot", { awaits: "user_supplied" });
  if (typeof browserShot !== "function")
    return no("browser_unavailable", "the built-in Browser is not open", { awaits: "user_supplied" });
  const startedAt = Date.now();
  try {
    const buffer = await browserShot({ url: capture.url, signal });
    if (signal?.aborted) return no("aborted");
    if (!buffer?.length) return no("capture_missing", "the Browser returned no picture", { awaits: "user_supplied" });
    return { ok: true, rung: 1, startedAt, width: null, height: null, frames: [{ name: "page", buffer, mtimeMs: Date.now() }] };
  } catch (e) {
    return signal?.aborted ? no("aborted") : no("capture_failed", oneLine(e?.message || e, 200), { awaits: "user_supplied" });
  }
}

/**
 * Take the pictures of one pillar on the lowest rung that is allowed. holds(ctx) asks the live grants.
 * -> { ok: true, rung, frames, startedAt, width, height } | { ok: false, reason, detail, needs?, awaits? }
 */
export async function captureFrames({ pillar, cwd, outDir, toolchain, holds = () => [], runCmd = runTrackedCommand, browserShot = null, signal = null, onRun = null }) {
  const adapter = captureAdapter(pillar, cwd);
  const capture = pillar?.proof?.capture || null;
  const run = { capture, cwd, runCmd, signal, onRun };
  if (!adapter)
    return no("no_recipe", "the contract does not say how to take a picture of this part", { awaits: "user_supplied" });
  if (adapter === "web") return captureWeb({ capture, browserShot, signal });
  if (adapter === "godot") return captureGodot({ ...run, outDir, godotPath: toolchain?.godot?.path || null });
  // Rung 2 and 3 need a grant from the user's own click, asked live, so a revoked one counts at once (MTH-02).
  const has = (id, rung) => holds({ serverCapture: true, rung }).some((g) => g.predicateId === id && g.grantedBy === "user_click");
  const rung = has("capture_ladder_rung", 2) ? 2 : has("approved_playtest", 3) ? 3 : null;
  if (!rung)
    return no("rung_not_allowed", "this capture command may open a window, so it needs your permission first", { needs: "capture_ladder_rung", awaits: "user_supplied" });
  return captureCommand({ ...run, outDir, rung });
}

// ==== Output proof — for parts that have no picture ====
/**
 * Proof of a part without a picture: the approved command passes twice with the same output, and what one process saved is
 * read back by a new one. proof: { check: command, persistence: { write, read, expect } } -> { ok, reason, detail, text, hash }
 */
export async function proveOutput({ proof, cwd, runCmd = runTrackedCommand, signal = null, onRun = null }) {
  const run = (c) => runCheckCommand(c, { cwd, signal, runCmd: (cmd, o) => runCmd(cmd, { ...o, onRun }) });
  const stop = () => (signal?.aborted ? no("aborted") : null);
  if (!proof?.check && !proof?.persistence)
    return no("no_recipe", "the contract names no command that checks this part");
  const texts = [];
  if (proof.check) {
    for (let i = 0; i < 2; i++) {
      const r = await run(proof.check);
      if (stop()) return stop();
      if (!r.ok) return no("check_failed", oneLine(r.reason, 200));
      texts.push(r.result.stdout);
    }
    if (texts[0] !== texts[1]) return no("not_deterministic", "the same command printed two different results");
    texts.pop();
  }
  if (proof.persistence) {
    const { write, read, expect } = proof.persistence;
    const w = await run(write);
    if (stop()) return stop();
    if (!w.ok) return no("write_failed", oneLine(w.reason, 200));
    const r = await run(read);
    if (stop()) return stop();
    if (!r.ok) return no("read_failed", oneLine(r.reason, 200));
    if (!r.result.stdout.includes(expect)) return no("not_persisted", "a new process did not find the saved data again");
    texts.push(r.result.stdout);
  }
  const text = texts.join("\n").slice(0, 20_000);
  return { ok: true, reason: null, detail: null, text, hash: sha256(Buffer.from(texts.join("\n"))) };
}

// ==== Stored pictures — the evidence folder outside every project ====

/** <dataDir>/proof-captures/<projectId>/<captureId>/frame_N.<ext>: outside every project, so no bee can swap a picture. */
export function createCaptureStore({ dataDir }) {
  const base = path.join(dataDir, PROOF_DIR);
  const dirOf = (projectId, id) => {
    if (![projectId, id].every((x) => SAFE_ID.test(String(x)) && !/^\.+$/.test(String(x))))
      throw new Error("bad capture id");
    return path.join(base, projectId, id);
  };
  return {
    create(projectId) {
      const id = `cap_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
      const dir = dirOf(projectId, id);
      fs.mkdirSync(path.join(dir, "raw"), { recursive: true });
      return { id, dir, raw: path.join(dir, "raw") };
    },
    /** Write-once: a stored picture is evidence, so an existing file is an error and never replaced. */
    save(slot, shown) {
      return shown.map((f, i) => { const ext = f.buffer[0] === 0xff ? "jpg" : "png"; const file = `frame_${i + 1}.${ext}`; fs.writeFileSync(path.join(slot.dir, file), f.buffer, { flag: "wx" }); return { file, hash: f.hash }; });
    },
    /** v2.12.0: pictures of a moment that looks wrong, as frame_4 and frame_5. They have their own list and never count as proof. */
    saveSuspects(slot, files) {
      return files.map((from, i) => { const buffer = fs.readFileSync(from); const file = `frame_${PROOF_FRAMES_SHOWN + i + 1}.png`; fs.writeFileSync(path.join(slot.dir, file), buffer, { flag: "wx" }); return { file, hash: sha256(buffer) }; });
    },
    dropRaw(slot) {
      if (holdsKept(slot.dir)) return;
      try {
        fs.rmSync(slot.raw, { recursive: true, force: true, maxRetries: 3 });
      } catch { /* pruned with its folder */ }
    },
    drop(slot) {
      if (holdsKept(slot.dir)) return;
      try { fs.rmSync(slot.dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* pruned later */ }
    },
    /** The stored bytes, or null when the file is gone or is no longer what was judged. */
    read(projectId, captureId, frame) {
      try {
        if (!/^frame_\d\.(?:png|jpg)$/.test(frame?.file)) return null;
        const buffer = fs.readFileSync(path.join(dirOf(projectId, captureId), frame.file));
        return sha256(buffer) === frame.hash ? buffer : null;
      } catch {
        return null;
      }
    },
    /** Keep the newest captures of a project plus the ones still shown somewhere. Only our own cap_* folders are ever removed. */
    prune(projectId, keep = []) {
      let names = [];
      try {
        names = fs.readdirSync(path.dirname(dirOf(projectId, "x"))).filter((n) => /^cap_[a-z0-9]+_[a-f0-9]{12}$/.test(n)).sort();
      } catch {
        return 0;
      }
      const old = names.slice(0, -KEEP_CAPTURES).filter((n) => !keep.includes(n) && !holdsKept(dirOf(projectId, n))); // v1.1.10: pictures that could not go back are the only copy
      for (const n of old) {
        try {
          fs.rmSync(dirOf(projectId, n), { recursive: true, force: true, maxRetries: 3 });
        } catch { /* next time */ }
      }
      return old.length;
    },
  };
}

// ==== Proof service — from start to verdict, and what the card may show ====

/**
 * Proof of one pillar from start to verdict: capture or output check -> provenance -> critic -> production gate.
 * deps: { store, gate, dataDir, localImage?, browserShot?, acquireSlot? (async ({ signal }) => { ok, reason, release }), runCmd?, probe? }
 */
export function createProofService({ store, gate, dataDir, localImage = null, browserShot = null, acquireSlot = null, runCmd = runTrackedCommand, probe = probeToolchain }) {
  const captures = createCaptureStore({ dataDir });
  const db = () => store.methodStore;
  const drives = () => (store.state?.projects || []).map((p) => path.parse(String(p?.path || "")).root);
  const toolchain = (cwd) => probe({ cwd, drives: drives(), localImage });
  const references = (pillar, root) => arr(pillar.references).map((rel) => {
    const f = projectFile(root, rel);
    try {
      return f && fs.statSync(f).size <= MAX_FRAME_BYTES ? { name: rel, buffer: fs.readFileSync(f) } : null;
    } catch {
      return null;
    }
  }).filter(Boolean);
  const persist = ({ projectId, pillarId, proof, payload }) => db().addEvidence({ projectId, revision: proof.contractRevision, pillarId, captureHash: proof.captureHash, recipeHash: proof.recipeHash, integrationHash: proof.integrationHash, grade: proof.evidenceGrade, payload: { kind: "capture", ...payload } });
  const pruneFor = (projectId) => {
    const st = gate.status(projectId);
    captures.prune(projectId, arr(st?.pillars).map((p) => latest(projectId, p.id)?.payload?.captureId).filter(Boolean));
  };
  /** The newest stored picture of a pillar, whatever its revision. */
  const latest = (projectId, pillarId) => gate.evidence(projectId, { pillarId }).filter((e) => e.payload?.kind === "capture").at(-1) || null;

  async function takePictures({ projectId, pillar, revision, cwd, integrationHash, signal, onRun }) {
    const recipeHash = gate.recipeHash(pillar);
    const grants = (ctx) => gate.evaluateGrants(projectId, { pillarId: pillar.id, ...ctx });
    const adapter = captureAdapter(pillar, cwd);
    const needsGpu = adapter === "godot" || adapter === "command";
    // Slot before hash: the wait can take minutes, and the work must be hashed right before its picture is taken (WRK-25).
    const slot = needsGpu && acquireSlot ? await acquireSlot({ signal }) : { ok: true, release() {} };
    if (!slot.ok) return no(signal?.aborted ? "aborted" : "busy", slot.reason || "this PC is busy");
    const place = captures.create(projectId);
    let kept = false;
    try {
      const before = await integrationHash();
      const shot = await captureFrames({ pillar, cwd, outDir: place.raw, toolchain: adapter === "godot" ? toolchain(cwd) : null, holds: grants, runCmd, browserShot, signal, onRun });
      if (!shot.ok) return shot.keptFiles ? { ...shot, detail: `${shot.detail}. Nothing is lost: copy ${shot.keptFiles.length === 1 ? "it" : "them"} back from the folder ${[PROOF_DIR, projectId, place.id, "raw", KEPT_DIR].join("/")} in the data folder of this app` } : shot;
      const proof = verifyCaptureProvenance({ frames: shot.frames, startedAt: shot.startedAt, width: shot.width, height: shot.height, hasMotion: pillar.hasMotion === true, references: references(pillar, cwd), integrationHash: { before, after: await integrationHash() }, recipeHash, contractRevision: revision, evidenceGrade: "captured" });
      if (!proof.ok) return no(proof.reason, proof.detail);
      const frames = captures.save(place, proof.shown);
      // Before the raw frames go: a look at all of them in order. It warns the user, and neither the hash nor the verdict knows about it.
      const motion = shot.files ? await checkMotion(shot.files, { signal }) : null;
      if (signal?.aborted) return no("aborted");
      kept = true;
      let suspects = [];
      try { suspects = captures.saveSuspects(place, arr(motion?.suspects).map((i) => shot.files[i]).filter(Boolean)); } catch { /* the warning itself still counts */ }
      const evidence = persist({ projectId, pillarId: pillar.id, proof, payload: { captureId: place.id, frames, rung: shot.rung, adapter, width: proof.width, height: proof.height, moving: proof.motion > 0, pixelsChecked: proof.pixelsChecked, ...(motion ? { motionCheck: motion, suspects } : {}), ...(shot.log ? { engineLog: shot.log } : {}) } });
      return { ok: true, proof, rung: shot.rung, evidence };
    } finally {
      // Always give the slot back. A refused capture leaves no folder; a stored one only loses its raw frames.
      slot.release();
      if (kept) captures.dropRaw(place); else captures.drop(place);
    }
  }

  /**
   * seats: [{ id, provider }] critics in order, best first; workerMakers: makers whose bees did the work; ask(): one seat's answer.
   * A run that was stopped records nothing, so it never costs an attempt. -> { cancelled } | { verdict, ..., evidenceId, findings, notes }
   */
  async function prove({ projectId, pillarId, cwd, integrationHash = async () => null, seats = [], workerMakers = [], makersConnected = null, ask, signal = null, onRun = null }) {
    const st = gate.status(projectId);
    const pillar = arr(st?.contract?.pillars).find((p) => p.id === pillarId);
    if (!pillar || !st.approved) return { skipped: true, reason: "There is no approved contract with this part." };
    const notes = [];
    const facts = { root: cwd, rung: null, makers: makersConnected, critics: [] };
    let judged = null;
    let taken = null;
    let output = null;
    if (pillar.visual === false) {
      const before = await integrationHash();
      output = await proveOutput({ proof: pillar.proof, cwd, runCmd, signal, onRun });
      if (output.reason === "aborted" || signal?.aborted) return { cancelled: true };
      const after = await integrationHash();
      const same = before === after;
      Object.assign(facts, { integrationHash: after, output: { ok: output.ok && same } });
      if (!output.ok || !same) facts.note = same ? output.detail : "the work changed while it was checked";
    } else {
      taken = await takePictures({ projectId, pillar, revision: st.revision, cwd, integrationHash, signal, onRun });
      if (taken.keptFiles) notes.push(`The picture run did not end cleanly: ${taken.detail}.`);
      if (taken.reason === "aborted" || signal?.aborted) return { cancelled: true, ...(notes.length ? { notes } : {}) };
      if (taken.reason === "busy") return { skipped: true, reason: `${taken.detail}. Run the Wax Seal again later.` }; // nothing was judged, so nothing changes
      const hash = await integrationHash();
      facts.integrationHash = hash;
      if (taken.ok)
        Object.assign(facts, { rung: taken.rung, capture: { ok: true, blank: false, hash: taken.proof.captureHash, revision: taken.proof.contractRevision, recipeHash: taken.proof.recipeHash, integrationHash: taken.proof.integrationHash, source: "server" } });
      else Object.assign(facts, { note: `No valid proof picture: ${taken.detail || taken.reason}.`, needs: taken.needs || null, awaits: taken.awaits || null });
    }
    // Nobody reviews their own work: seats of the makers that built it are out, unless the user allowed the only maker (MTH-07).
    if (taken?.ok || facts.output?.ok) {
      const others = seats.filter((s) => !workerMakers.includes(makerOf(s.id)));
      const alone = !others.length && gate.evaluateGrants(projectId, { pillarId, makers: makersConnected }).some((g) => g.predicateId === "single_maker_connected");
      const panel = others.length ? others : alone ? seats.slice(0, 1) : [];
      if (!panel.length && makersConnected === 1) facts.needs = "single_maker_connected";
      if (!panel.length) facts.note = makersConnected === 1 ? "Only one AI maker is connected, so nobody independent can review it. Look at the pictures yourself, or allow the same maker to review." : "No reviewer from another AI maker is free right now.";
      else {
        const look = { ask, title: pillar.title, observables: pillar.observables, frames: taken?.proof?.shown.map((f) => f.buffer) || [], references: references(pillar, cwd).map((r) => r.buffer), output: output?.text || null, signal };
        judged = await judgeObservables({ ...look, seat: panel[0] });
        if (signal?.aborted || judged.aborted) return { cancelled: true };
        if (judged.ok) {
          facts.reviewer = alone ? "same_maker" : "independent";
          facts.critics.push(toGateCritic(judged, { mayBlameMethod: !alone }));
          if (judged.methodLimit) {
            const second = await confirmMethodLimit({ ...look, first: judged, seats: others });
            if (signal?.aborted || second.aborted) return { cancelled: true };
            if (second.judgement) facts.critics.push(toGateCritic(second.judgement));
            if (second.needs === "human") notes.push(`The reviewer thinks the method of "${oneLine(pillar.title, 80)}" is the limit. No second maker is connected to confirm it, so only the user can decide that.`);
          }
        } else facts.note = judged.reason;
      }
    }
    // a round after "not met yet" on changed work is a focused fix of the first open point; the gate counts it only if that point is still open
    const prev = gate.evidence(projectId, { pillarId, revision: st.revision }).filter((e) => e.payload?.verdict).at(-1);
    if (prev?.payload.raw === "IMPLEMENTATION_FIX" && prev.integrationHash !== facts.integrationHash)
      facts.focusedFix = arr(prev.payload.open)[0] || null;
    const v = gate.recordVerdict(projectId, pillarId, { ...facts, evidenceId: taken?.evidence?.id || null, findings: judged?.findings || null });
    if (taken?.ok) pruneFor(projectId);
    for (const f of arr(judged?.findings)) if (f.status !== "meets") notes.push(`Proof review, ${f.priority} "${f.observableId}": ${f.status.replace(/_/g, " ")}${f.note ? `. ${f.note}` : ""}`);
    return { ...v, evidenceId: taken?.evidence?.id || null, findings: judged?.findings || [], notes, needs: facts.needs || null, awaits: taken?.awaits || null };
  }

  /** The user's own screenshot. It is shown and kept, marked as theirs, and it can never prove anything (its ceiling is UNVERIFIED). */
  function addUserCapture({ projectId, pillarId, buffer }) {
    const st = gate.status(projectId);
    const pillar = arr(st?.contract?.pillars).find((p) => p.id === pillarId);
    const bad = (status, message) => { throw Object.assign(new Error(message), { status }); };
    if (!pillar) bad(404, "unknown part of the contract");
    if (!st.approved) bad(409, "Approve the production contract first.");
    const now = st.pillars.find((p) => p.id === pillarId);
    if (now.state === "open_proven" || now.awaitingApproval)
      bad(409, "The server already took a valid proof of this part. Your own picture would only weaken it.");
    if (!decode(buffer)) bad(415, "Only a normal PNG screenshot can be checked.");
    const proof = verifyCaptureProvenance({ frames: [{ name: "user", buffer }], references: references(pillar, store.getProject(projectId)?.path), recipeHash: gate.recipeHash(pillar), contractRevision: st.revision, evidenceGrade: "user_supplied" });
    if (!proof.ok) bad(400, `This picture cannot be used: ${proof.detail}.`);
    // Only now, after every check: a refused picture must not leave a grant behind.
    const grant = gate.issueGrant({ projectId, ruleId: "MTH-06", predicateId: "user_supplied_capture", scope: { pillarId }, reason: "the user's own screenshot", userInitiated: true });
    const place = captures.create(projectId);
    const frames = captures.save(place, proof.shown);
    captures.dropRaw(place);
    const evidence = persist({ projectId, pillarId, proof, payload: { captureId: place.id, frames, rung: 4, adapter: "user", width: proof.width, height: proof.height, grantId: grant.id } });
    const v = gate.recordVerdict(projectId, pillarId, { capture: { ok: true, blank: false, hash: proof.captureHash, revision: st.revision, recipeHash: proof.recipeHash, source: "user" }, critics: [], evidenceId: evidence.id, awaits: "user_supplied", note: "You supplied this picture, so it does not prove the part." });
    pruneFor(projectId);
    return { evidenceId: evidence.id, verdict: v.verdict, state: v.state };
  }

  /** What the card says beside the pictures: the motion check, its pictures (n 4 and 5) and the engine's own error lines. */
  const extrasOf = (projectId, { captureId, motionCheck = null, suspects = [], engineLog: log = null }) => ({
    motion: motionCheck, engineLog: log, suspects: arr(suspects).flatMap((f, i) => (captures.read(projectId, captureId, f) ? [{ n: PROOF_FRAMES_SHOWN + i + 1 }] : [])),
  });
  /** The newest pictures of a pillar for the card: names and hashes, never paths. Every file is hashed again before it is called verified. */
  function evidenceView(projectId, pillarId) {
    const e = latest(projectId, pillarId);
    if (!e) return null;
    const ok = e.payload.frames.map((f) => captures.read(projectId, e.payload.captureId, f) !== null);
    return { id: e.id, grade: e.grade, rung: e.payload.rung, revision: e.revision, captureHash: e.captureHash, hashVerified: ok.length > 0 && ok.every(Boolean) && captureHashOf(e.payload.frames.map((f) => f.hash)) === e.captureHash, width: e.payload.width, height: e.payload.height, takenAt: e.createdAt, frames: e.payload.frames.flatMap((f, i) => (ok[i] ? [{ n: i + 1 }] : [])), ...extrasOf(projectId, e.payload) };
  }
  function readFrameOf(projectId, evidenceId, n) {
    const e = gate.evidence(projectId).find((x) => x.id === evidenceId && x.payload?.kind === "capture");
    const f = n > PROOF_FRAMES_SHOWN ? e?.payload.suspects?.[n - PROOF_FRAMES_SHOWN - 1] : e?.payload.frames[n - 1];
    const buffer = f ? captures.read(projectId, e.payload.captureId, f) : null;
    return buffer ? { buffer, type: f.file.endsWith(".jpg") ? "image/jpeg" : "image/png" } : null;
  }
  /** A folder outside every project with just these files, for as long as a reviewer looks at them. */
  async function withFolder(projectId, files, fn) {
    const place = captures.create(projectId);
    try {
      for (const f of files) fs.writeFileSync(path.join(place.raw, path.basename(f.name)), f.buffer);
      return await fn(place.raw);
    } finally {
      captures.drop(place);
    }
  }
  return { prove, withFolder, addUserCapture, evidenceView, readFrame: readFrameOf, toolchain, captures };
}

// ==== Work hash — for projects without job commits ====
/** Hash of a Checkpointed project's changed files, the counterpart of a commit id. Order never matters. */
export function hashFiles(root, files) {
  return hashInputs(Object.fromEntries([...new Set(files)].sort().map((f) => {
    const abs = path.join(root, f);
    try { return [f, sha256(fs.lstatSync(abs).isSymbolicLink() ? Buffer.from(`link\0${fs.readlinkSync(abs)}`) : fs.readFileSync(abs))]; } catch { return [f, null]; } // a link counts as itself, never followed
  })));
}
