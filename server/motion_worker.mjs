// v2.12.0 (MTH-06): the thread of motion_check.mjs. It decodes one picture at a time and keeps only a small grid of each, so
// memory stays flat however many frames there are. It answers once: { ok, checked, warnings, stopped } or { ok: false, error }.
import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { decodePng } from "./image_metrics.mjs";
import { analyzeMotion, cellsOf } from "./motion_check.mjs";

const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const until = Date.now() + workerData.softMs;
const grids = [];
let error = null; // why it ended early. It is saved and shown, so it never holds a path.
for (const file of workerData.files) {
  if (grids.length && Date.now() > until) { error = "it took too long"; break; } // consecutive frames only, so a late one cannot be skipped to
  try {
    if (fs.statSync(file).size > MAX_FRAME_BYTES) throw new Error("a picture is too large");
    grids.push(cellsOf(decodePng(fs.readFileSync(file))));
  } catch (e) { error = e?.syscall ? `picture ${grids.length + 1} could not be read (${e.code})` : `picture ${grids.length + 1}: ${String(e?.message || e)}`; break; }
}
if (grids.length < 3) parentPort.postMessage({ ok: false, error: error || "too few pictures could be read" });
else parentPort.postMessage({ ok: true, checked: grids.length, warnings: analyzeMotion(grids), stopped: error });
