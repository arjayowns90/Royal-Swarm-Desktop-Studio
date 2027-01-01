// v2.12.0 (MTH-06): does something jump, flicker or go blank for a moment between the pictures of one Godot capture?
// It only warns. It never decides about a proof, and its pictures never reach a reviewer (docs/WORKFLOW_CONTRACTS.md, section 5).
//
// Does NOT own: taking or judging pictures (proof_capture.mjs). The worker (motion_worker.mjs) decodes, this file compares.
// Data flow: raw frame files -> motion_worker.mjs (one picture at a time -> small grid) -> analyzeMotion() -> warnings + frame numbers.
// Limits: a capture has a fixed frame rate, so a glitch shorter than one picture is not seen, and real frames per second are not measured.
import { Worker } from "node:worker_threads";
import { combineScrub } from "./secret_cleaner.mjs"; // v1.3.1 (DAT-23)

export const MOTION_MAX_FRAMES = 60;
export const MOTION_MAX_SUSPECTS = 2;
export const MOTION_COLS = 32;
export const MOTION_ROWS = 18;
/** The worker stops reading pictures after this long and reports how many it saw; the hard limit ends it whatever it does. */
const SOFT_LIMIT_MS = 15_000;
const HARD_LIMIT_MS = 25_000;

const SHARP = 24; // change of a cell's mean brightness or colour (0..255) that somebody notices
const SAME = 0.25; // "back where it was" = within this share of the jump
const BACK_WITHIN = 4;
const FLICKER_TURNS = 4;
const MIN_CELLS = 2;
const STRONG = 60; // one cell alone counts only from this change on: compression, dithering and thin edges stay far below it
const NEAR = 2; // cells around an area that have to look the same again
const NEAR_ONE = 8; // the same for one cell alone: something small that flies past leaves its neighbourhood quickly
const FLAT = 2; // spread of the cells of a one-tone picture
const NOT_FLAT = 6;

/** Decoded picture -> mean RGB of COLS x ROWS cells. This grid is all that is kept of a frame. */
export function cellsOf(img, cols = MOTION_COLS, rows = MOTION_ROWS) {
  const out = new Float32Array(cols * rows * 3);
  const count = new Uint32Array(cols * rows);
  const step = Math.max(1, Math.floor(Math.min(img.width / cols, img.height / rows) / 8));
  for (let y = 0; y < img.height; y += step) for (let x = 0; x < img.width; x += step) {
    const cell = Math.floor((y * rows) / img.height) * cols + Math.floor((x * cols) / img.width);
    const p = (y * img.width + x) * img.channels;
    const a = img.channels === 4 ? img.data[p + 3] / 255 : 1;
    for (let c = 0; c < 3; c++) out[cell * 3 + c] += img.data[p + c] * a;
    count[cell]++;
  }
  for (let i = 0; i < count.length; i++) for (let c = 0; c < 3; c++) out[i * 3 + c] /= count[i] || 1;
  return out;
}

const apart = (a, b, cell) => Math.max(Math.abs(a[cell * 3] - b[cell * 3]), Math.abs(a[cell * 3 + 1] - b[cell * 3 + 1]), Math.abs(a[cell * 3 + 2] - b[cell * 3 + 2]));
function spread(g) {
  const v = [];
  for (let i = 0; i < g.length; i += 3) v.push((g[i] + g[i + 1] + g[i + 2]) / 3);
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
}
/** Connected groups of cells (8 neighbours). */
function groups(cells, cols) {
  const left = new Set(cells); const out = [];
  while (left.size) {
    const todo = [left.values().next().value]; const group = [];
    left.delete(todo[0]);
    while (todo.length) {
      const c = todo.pop(); group.push(c);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = (c % cols) + dx; const n = c + dy * cols + dx;
        if (x >= 0 && x < cols && left.delete(n)) todo.push(n);
      }
    }
    out.push(group);
  }
  return out;
}
const near = (cell, group, cols, by) => group.some((g) => Math.abs((g % cols) - (cell % cols)) <= by && Math.abs(Math.floor(g / cols) - Math.floor(cell / cols)) <= by);

/**
 * Grids of consecutive frames -> [{ kind: "blank" | "flicker" | "snap_back", frame (1-based), frames, cells }], worst first.
 * snap_back: an area jumps and stands at its old look again 1-4 frames later. Something that merely moves past changes its
 * neighbourhood as well, so it is no snap-back. flicker: an area alternates between two looks. blank: one-tone pictures between normal ones.
 * An area is two cells or more, or one cell with a strong change (STRONG).
 */
export function analyzeMotion(grids, { cols = MOTION_COLS } = {}) {
  const n = grids.length; const cells = n ? grids[0].length / 3 : 0;
  const found = [];
  const flat = grids.map(spread);
  const blankAt = new Set();
  for (let i = 1; i < n; i++) {
    if (flat[i] >= FLAT || flat[i - 1] < NOT_FLAT) continue; // a fade gets flat slowly, a black start has nothing before it
    let end = i;
    while (end < n && flat[end] < FLAT) end++;
    if (end < n && end - i <= BACK_WITHIN && flat[end] >= NOT_FLAT) { found.push({ kind: "blank", frame: i + 1, frames: end - i, cells }); for (let k = i; k <= end; k++) blankAt.add(k); }
    i = end;
  }
  const flickering = new Map(); // cell -> first frame
  const strong = new Set(); // flickering cells whose every change was a strong one
  for (let c = 0; c < cells; c++) {
    let turns = 0; let least = Infinity;
    for (let i = 2; i < n; i++) {
      const jump = apart(grids[i - 1], grids[i - 2], c);
      const again = jump >= SHARP && apart(grids[i], grids[i - 1], c) >= SHARP && apart(grids[i], grids[i - 2], c) <= jump * SAME && !blankAt.has(i) && !blankAt.has(i - 1);
      turns = again ? turns + 1 : 0;
      least = again ? Math.min(least, jump, apart(grids[i], grids[i - 1], c)) : Infinity;
      if (turns >= FLICKER_TURNS - 1 && least >= STRONG) strong.add(c);
      if (turns === FLICKER_TURNS - 1 && !flickering.has(c)) flickering.set(c, i - FLICKER_TURNS + 1);
    }
  }
  for (const g of groups([...flickering.keys()], cols)) if (g.length >= MIN_CELLS || strong.has(g[0])) found.push({ kind: "flicker", frame: Math.min(...g.map((c) => flickering.get(c))) + 1, frames: FLICKER_TURNS, cells: g.length });
  for (let i = 1; i < n - 1; i++) {
    if (blankAt.has(i)) continue;
    const moved = [];
    for (let c = 0; c < cells; c++) if (!flickering.has(c) && apart(grids[i], grids[i - 1], c) >= SHARP) moved.push(c);
    for (const area of groups(moved, cols)) {
      const alone = area.length < MIN_CELLS;
      if (alone && apart(grids[i], grids[i - 1], area[0]) < STRONG) continue;
      for (let k = 1; k <= BACK_WITHIN && i + k < n; k++) {
        if (blankAt.has(i + k)) break;
        const back = area.filter((c) => { const jump = apart(grids[i], grids[i - 1], c); return apart(grids[i + k], grids[i - 1], c) <= jump * SAME && apart(grids[i + k], grids[i + k - 1], c) >= SHARP; });
        if (back.length < Math.min(MIN_CELLS, area.length) || back.length < area.length * 0.8) continue;
        // compared with the picture before the jump, the whole neighbourhood has to look the same again
        let other = 0;
        for (let c = 0; c < cells; c++) if (apart(grids[i + k], grids[i - 1], c) >= SHARP && near(c, area, cols, alone ? NEAR_ONE : NEAR)) other++;
        if (other <= area.length * 0.2) found.push({ kind: "snap_back", frame: i + 1, frames: k, cells: area.length });
        break;
      }
    }
  }
  const rank = { blank: 0, flicker: 1, snap_back: 2 };
  return found.sort((a, b) => rank[a.kind] - rank[b.kind] || b.cells - a.cells || a.frame - b.frame);
}

/** Frames (0-based) worth showing: the worst findings, each frame once. */
export const suspectFrames = (warnings) => [...new Set(warnings.map((w) => w.frame - 1))].slice(0, MOTION_MAX_SUSPECTS);

/**
 * Raw frame files in order -> { status: "checked", checked, total, warnings, suspects, stopped? } | { status: "not_checked", total, reason }.
 * stopped: why it ended before the last picture it was asked to look at.
 * Never throws and never blocks the server: the pictures are decoded in a worker thread with a time limit, and Stop ends it.
 */
export function checkMotion(files, { signal = null, softMs = SOFT_LIMIT_MS, hardMs = HARD_LIMIT_MS, workerUrl = new URL("./motion_worker.mjs", import.meta.url) } = {}) {
  const total = files.length;
  const not = (reason) => ({ status: "not_checked", total, reason });
  if (total < 3) return Promise.resolve(not("too few pictures"));
  if (signal?.aborted) return Promise.resolve(not("stopped"));
  return new Promise((resolve) => {
    let worker = null; let timer = null; let done = false;
    const end = (r) => {
      if (done) return; // terminate() below fires "exit" too: the first answer wins
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const gone = worker ? worker.terminate() : null; // the files are deleted next, so nobody may still hold one open
      Promise.resolve(gone).catch(() => {}).then(() => resolve(r));
    };
    const onAbort = () => end(not("stopped"));
    try {
      worker = new Worker(workerUrl, { workerData: { files: files.slice(0, MOTION_MAX_FRAMES), softMs }, resourceLimits: { maxOldGenerationSizeMb: 256 }, stdout: true, stderr: true });
    } catch (e) { resolve(not(`the check could not start: ${String(e?.message || e).slice(0, 120)}`)); return; }
    timer = setTimeout(() => end(not("it took too long")), hardMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (m) => end(m?.ok ? { status: "checked", checked: m.checked, total, warnings: m.warnings.slice(0, 6), suspects: suspectFrames(m.warnings), ...(m.stopped ? { stopped: String(m.stopped).slice(0, 160) } : {}) } : not(String(m?.error || "the pictures could not be read").slice(0, 160))));
    worker.once("error", (e) => end(not(`the check failed: ${String(e?.message || e).slice(0, 120)}`)));
    worker.once("exit", () => end(not("the check ended early")));
  });
}

// ==== Godot's own messages ====
const ENGINE_ERROR_RE = /^\s*(?:(?:USER\s+)?(?:SHADER\s+|SCRIPT\s+)?ERROR)\s*:\s*\S/;
const LOG_LINES = 3;
const LOG_LINE_CHARS = 220;
/**
 * Error lines Godot printed, even when it ended with exit code 0: { available, errors, lines }. runs: the capture first, then the import
 * before it, whose errors count as well. available: false = the capture printed nothing at all and no error is known, so nobody knows;
 * that is never "no errors". Folders become "<project>" and secrets are removed.
 */
export function engineLog(runs, { projectDir = "", scrub } = {}) {
  const mask = combineScrub(scrub);
  const texts = [runs].flat().map((r) => [r?.stdout, r?.stderr].map((s) => String(s ?? "")).join("\n").replace(/\u001b\[[0-9;]*[A-Za-z]/g, ""));
  const all = texts.join("\n").split(/\r?\n/).filter((l) => ENGINE_ERROR_RE.test(l));
  if (!all.length && !texts[0]?.trim()) return { available: false, errors: 0, lines: [] };
  const roots = [projectDir, projectDir.replace(/\\/g, "/")].filter(Boolean);
  const clean = (l) => {
    let s = l.trim();
    for (const root of roots) s = s.replaceAll(root, "<project>");
    s = mask(s).replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/gi, "<home>").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ");
    return s.length > LOG_LINE_CHARS ? `${s.slice(0, LOG_LINE_CHARS - 1)}…` : s;
  };
  return { available: true, errors: all.length, lines: [...new Set(all.map(clean))].slice(0, LOG_LINES) };
}
