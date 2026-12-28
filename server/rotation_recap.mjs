// v1.1.1 (CTX-09): what a Queen session that was given up hands over to the next one. Pure and synchronous, no disk, no git.
// The first prompt of the new session has the chat's own history, but not what only the old session knew: her own hidden note
// (meta.rotationHandoff), the files she read and which bees reported what. context_meter.mjs must not import this file.
import { FRESH_NOTE_END, clipMiddleBytes, safeSlice } from "./context_meter.mjs";
import { isTranscriptPath, transcriptRoots } from "./queen_reads.mjs";
import { neutralizeControlMarkers } from "./wave_planner.mjs";

export const ROTATION_RECAP_MAX_BYTES = 4096;
export const HANDOFF_MAX_BYTES = 2000;
/** So many messages of the user and the Queen after the rotation, the recap has done its work. */
export const ROTATION_RECAP_MAX_AGE = 24;
/** From this share of the session ceiling on, every reply is asked for a handoff note. */
export const HANDOFF_ASK_SHARE = 0.75;
export const RECAP_MAX_FILES = 20;
const BEE_REPORT_CHARS = 160;
const RECAP_MAX_BEES = 60; // more never fit into the bytes

const bytes = (s) => Buffer.byteLength(s, "utf8");
const flat = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
/** Only the server may write these lines (fresh_start.mjs). */
const isServerLine = (line) => /^[\s>*_#-]*(?:The user said|Checked by Royal-Swarm)\s*:/i.test(line.normalize("NFKC").replace(/\p{Cf}/gu, ""));

/** The handoff note as it may be saved and quoted: no secrets, no marks, no forged server lines, at most 2,000 bytes. "" = nothing left. */
export function cleanHandoff(raw, { scrub } = {}) {
  if (typeof raw !== "string") return "";
  let text = typeof scrub === "function" ? String(scrub(raw) ?? "") : raw;
  for (let before = null; before !== text;) { // again, because taking one mark out can leave another one behind
    before = text;
    for (const mark of ["<!--", "-->", FRESH_NOTE_END]) text = text.replaceAll(mark, "");
  }
  text = text.split(/\r\n|[\n\r\u2028\u2029]/).filter((l) => !isServerLine(l)).join("\n").trim();
  return clipMiddleBytes(neutralizeControlMarkers(text), HANDOFF_MAX_BYTES).trim();
}

/** "> Bee: done, branch x: the end of its report" */
function beeLine(m) {
  const meta = m.meta || {};
  const status = meta.blocked ? "blocked" : meta.stopped ? "stopped" : meta.ok ? "done" : "failed";
  const branch = flat(meta.worktree?.branch);
  return `> ${safeSlice(flat(meta.worker || meta.workerId || "Bee"), 0, 60)}: ${status}${branch ? `, branch ${safeSlice(branch, 0, 120)}` : ""}: ${safeSlice(flat(neutralizeControlMarkers(String(m.text ?? ""))), -BEE_REPORT_CHARS)}`;
}

/**
 * The recap as prompt lines, or [] when there is nothing to hand over. It covers the session that ended with the newest rotated
 * reply. A newer Fresh Start replaces it, and it fades after ROTATION_RECAP_MAX_AGE messages. force = the session was lost right now
 * (the CLI could not open it again, or it was ended for its pictures), so everything up to the last message counts.
 */
export function rotationRecapLines(messages, { force = false } = {}) {
  const all = Array.isArray(messages) ? messages : [];
  const isRotated = (m) => m?.role === "queen" && Boolean(m.meta?.sessionRotated);
  const at = all.findLastIndex(isRotated);
  if (at < 0 && !force) return [];
  const freshAt = all.reduce((t, m) => (m?.meta?.freshHandoff === true ? Math.max(t, Number(m.meta.compactedAt || m.at) || 0) : t), -1);
  if (!force) {
    if (freshAt >= (Number(all[at].at) || 0)) return [];
    if (all.slice(at + 1).filter((m) => m?.role === "user" || m?.role === "queen").length > ROTATION_RECAP_MAX_AGE) return [];
  }
  const from = at > 0 ? all.slice(0, at).findLastIndex(isRotated) + 1 : 0;
  // A Fresh Start keeps the latest messages behind its note, so what is older than it is told by the time and not by the place.
  const range = all.slice(from, force ? undefined : at + 1).filter((m) => m && !(freshAt >= 0 && Number(m.at) <= freshAt));

  const note = cleanHandoff(range.findLast((m) => m.role === "queen" && m.meta?.rotationHandoff)?.meta.rotationHandoff).split("\n").filter((l) => l.trim()).map((l) => `> ${l}`);
  const files = []; const seen = new Set(); const roots = transcriptRoots();
  for (const m of range.toReversed()) for (const s of (m.role === "queen" && Array.isArray(m.meta?.steps) ? m.meta.steps : []).toReversed()) {
    const file = s?.kind === "read" ? flat(s.summary) : "";
    const key = file.replace(/\\/g, "/").toLowerCase();
    if (!file || files.length >= RECAP_MAX_FILES || seen.has(key) || isTranscriptPath(file, { roots })) continue;
    seen.add(key);
    files.push(`> ${file}`);
  }
  const bees = range.filter((m) => m.role === "worker" && !m.meta?.direct).slice(-RECAP_MAX_BEES).map(beeLine);

  const build = () => {
    const parts = [...(note.length ? ["Your own note from the session that ended:", ...note] : []), ...(files.length ? ["Files you read in it (newest first; read one again only when you need it):", ...files] : []), ...(bees.length ? ["Your bees in it, with the end of each report:", ...bees] : [])];
    return parts.length ? ["", "## Session recap", "Newer messages and the Fresh Start note win over this recap.", ...parts] : [];
  };
  let lines = build();
  while (bytes(lines.join("\n")) > ROTATION_RECAP_MAX_BYTES) {
    if (bees.length) bees.shift(); else if (files.length) files.pop(); else note.pop();
    lines = build();
  }
  return lines;
}
