// v1.2.1 Bees panel (formerly "Active Bees"): four fixed sections, top to bottom —
//   1. 👑 QUEEN BEE (REVIEW & ESCALATION)  red card, crowned pixel-art Queen, effort chevrons, Fable pill, live / idle readout
//   2. ⏳ QUEUED (N)                        waiting bees (slot / cooldown / hardware guard / quota reset) + 1-click cancel ×
//   3. 🐝 BUZZING NOW (N)                   live provider-colored bee cards, ticking timers, Stop ■
//   4. ▾ FINISHED (N)                       collapsible responsive card grid with ✓ / ✕ / • corner badges (click -> Inspector)
//                                           v1.2.30: newest 50 cards + "Show 50 more (X remaining)" / "Show all", true
//                                           per-status totals and a filter that searches the whole history
// Pure string rendering (no DOM), so the section order and markup are unit-tested in Node.

import { cliIconSvg, cliIconKey } from "./cli_icons.js";
import { activityTiming, idleLabel, sanitizeActivityText, WORKER_STALL_SEC } from "./worker_activity.js";
import { esc, lightningTagHtml } from "./shared_utils.js";

// v2.14.0 (BEE-01): with `groups` (createBeeGroups() + groupContext()) the same cards fill four bands instead: Queen Bee of
// the open chat (never scrolls away) -> Queued Bees -> Active Bees by Project > Department -> ONE global Finished Bees.
export const BEE_SECTIONS = Object.freeze(["queen", "queued", "buzzing", "finished"]);
export const SECTION_LABELS = Object.freeze({
  queen: "👑 QUEEN BEE (REVIEW & ESCALATION)", queued: "⏳ QUEUED", buzzing: "🐝 BUZZING NOW", finished: "FINISHED",
});
export const FINISHED_STATUSES = Object.freeze(["done", "failed", "stopped", "blocked"]);
/** v1.2.30: finished cards rendered per page (the history itself is unlimited). */
export const FINISHED_PAGE = 50;
/** Show the finished-history filter box once the history is longer than one page. */
export const FINISHED_FILTER_MIN = FINISHED_PAGE;

const isQueen = (w) => w?.role === "queen";
/** v1.2.15: task type -> short label for generated bee names ("Fix bee 2"); mirrors server/state_store.mjs. */
export const BEE_TASK_LABELS = Object.freeze({
  code: "Code", fix: "Fix", build: "Build", test: "Test", read_heavy: "Reader", web_research: "Research",
  summarize: "Summary", boilerplate: "Draft", queen: "Queen", plan: "Plan", review: "Review",
});
const ID_LIKE = /^(?:w|queen|direct|run|q)_[\w-]*$|^[a-z0-9]{8,}(?:_[a-z0-9]+)+$/i;
/**
 * v1.2.15: readable name for any worker record, never its raw id (the id stays in data-id / tooltips). Order: the
 * stored name, a Direct chat's model label, else "<Task> bee <n>" (n from the dispatch index inside an old id).
 */
export function beeName(w) {
  if (!w) return "Worker bee";
  const own = typeof w.name === "string" ? w.name.trim() : "";
  if (own && !ID_LIKE.test(own)) return own;
  if (w.role === "direct") return String(w.modelLabel || "").trim() || "Direct chat";
  const base = `${BEE_TASK_LABELS[w.taskType] || "Worker"} bee`;
  const idx = /^w_[a-z0-9]+_(\d+)_/i.exec(String(w.id || ""));
  return idx ? `${base} ${Number(idx[1]) + 1}` : base;
}
/** v1.2.5: visible bee name. The Queen is always "Queen Bee" (never a raw id like queen_mxiv3iyf_uvyu); data-id keeps the real id. */
export function beeDisplayName(w) {
  if (!w) return "Queen Bee";
  if (isQueen(w) || /^queen[_-]/i.test(String(w.id || ""))) return "Queen Bee";
  if (w.role === "direct") return (typeof w.name === "string" && w.name.trim() && !ID_LIKE.test(w.name.trim()) ? w.name.trim() : "") || "Direct chat"; // v1.2.6
  return beeName(w);
}

// ---------------------------------------------------------------- pixel-art bee sprite (16 x 10 grid, crisp edges)
// w wing · h head · B body · S stripe · E eye · T stinger · l leg · a antenna · C crown (queen only, replaces antennae)
const SPRITE = Object.freeze([
  "........ww.ww...",
  ".......wwwwwww..",
  "..a..a.wwwwwww..",
  "...aa...wwwww...",
  "..hhh.BBSBBSBB..",
  ".hhhhhBBSBBSBBB.",
  ".hEhhhBBSBBSBBBT",
  ".hhhhhBBSBBSBBB.",
  "..hhh.BBSBBSBB..",
  "...l...l...l....",
]);
const CROWN = Object.freeze(["", "", ".C.C.C", ".CCCCC"]);

/** Crisp pixel-art bee in the provider color (`crown` = the Queen). Horizontal runs are merged into one rect each. */
export function beeSprite(color, { size = 28, crown = false } = {}) {
  const fills = { w: "#d8ecff", h: color, B: color, S: "#1b1407", E: "#101114", T: "#1b1407", l: "#1b1407", a: "#1b1407", C: "#ffd54a" };
  const grid = SPRITE.map((row, y) => {
    if (!crown) return row;
    const c = CROWN[y] || "";
    let r = row;
    if (y === 2 || y === 3) r = r.slice(0, 1) + "....." + r.slice(6); // no antennae under the crown
    return [...r].map((ch, x) => (c[x] === "C" ? "C" : ch)).join("");
  });
  const rects = [];
  grid.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const ch = row[x];
      if (ch === "." || !fills[ch]) { x++; continue; }
      let n = 1; while (row[x + n] === ch) n++;
      rects.push(`<rect x="${x}" y="${y}" width="${n}" height="1" fill="${esc(fills[ch])}"${ch === "w" ? ' opacity=".8" class="bz-wing"' : ""}/>`);
      x += n;
    }
  });
  return `<svg class="bz-sprite" width="${size}" height="${Math.round((size * 10) / 16)}" viewBox="0 0 16 10" shape-rendering="crispEdges" aria-hidden="true">${rects.join("")}</svg>`;
}

/** Effort chevrons (one for low up to six for ultra). */
export function effortLevel(effort) { return { low: 1, medium: 2, med: 2, high: 3, xhigh: 4, extra: 4, max: 5, ultra: 6 }[String(effort || "").toLowerCase()] || 0; }
export function effortChevrons(effort) {
  const n = effortLevel(effort); if (!n) return "";
  const gap = 3.4; const h = Math.ceil(5 + (n - 1) * gap);
  const paths = Array.from({ length: n }, (_, i) => { const y = 1.2 + i * gap; return `<path d="M1.5 ${(y + 2.6).toFixed(1)} 5.5 ${y.toFixed(1)} 9.5 ${(y + 2.6).toFixed(1)}"/>`; }).join("");
  const label = { 1: "Low", 2: "Medium", 3: "High", 4: "Extra-high", 5: "Max", 6: "Ultra" }[n];
  return `<span class="bz-eff" data-effort="${n}" title="Effort: ${label}" aria-label="Effort: ${label}"><svg width="11" height="${h}" viewBox="0 0 11 ${h}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${paths}</svg></span>`;
}

/** v1.2.30: a worker timestamp (epoch ms, digit string or ISO string) as epoch ms; 0 when missing / unparseable. */
export function beeTimeMs(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : 0;
  if (typeof v !== "string" || !v.trim()) return 0;
  const t = v.trim();
  const n = /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : Date.parse(t);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
/** v1.2.30: when a bee finished (endedAt || finishedAt || updatedAt || startedAt), numbers and ISO strings alike. */
export const beeFinishedMs = (w) => beeTimeMs(w?.endedAt) || beeTimeMs(w?.finishedAt) || beeTimeMs(w?.updatedAt) || beeTimeMs(w?.startedAt);

/** v1.2.30: does a bee match the finished-history filter? Every word must appear in its name / task / summary / model / id. */
export function beeMatches(w, q) {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [beeDisplayName(w), w.name, w.id, w.task, w.summary, w.role, w.model, w.modelLabel, w.providerId, w.status, w.wave, w.error]
    .filter((x) => typeof x === "string" && x).join("\n").toLowerCase();
  return words.every((x) => hay.includes(x));
}

/** v1.2.30: finished totals per status ({ done, failed, blocked, stopped }) over the whole history. */
export function finishedTally(finished = []) {
  const t = { done: 0, failed: 0, blocked: 0, stopped: 0 };
  for (const w of finished) if (w.status in t) t[w.status]++;
  return t;
}

/**
 * v2.1.7: idle / stall row of a running bee ("last active 12s ago" or a stall warning). data-act-at carries the last
 * activity time so the app's existing 1 s timer tick rewrites only this text (textContent) and the .stalled class.
 */
export function beeIdleHtml(w, now = Date.now()) {
  const stallSec = Number(w?.stallAfterSec) > 0 ? Number(w.stallAfterSec) : WORKER_STALL_SEC;
  const at = Number(w?.lastActivityAt) || Number(w?.startedAt) || 0;
  if (!at) return "";
  const { idleSec, stalled } = activityTiming({ startedAt: Number(w.startedAt) || at, lastActivityAt: at }, now, stallSec);
  return `<div class="bz-idle${stalled ? " stalled" : ""}" data-bz-idle="${esc(w.id)}" data-act-at="${esc(at)}" data-stall-sec="${esc(stallSec)}" aria-live="off">${esc(idleLabel(idleSec, stallSec))}</div>`;
}

/** v2.12.2 (WRK-24): the newest regular look at what this bee really did; "" until the first one. */
export function beeCheckHtml(w) {
  const text = sanitizeActivityText(w?.activityCheck?.text || "", 240);
  return text ? `<div class="bz-check${w.activityCheck.active === false ? " quiet" : ""}" data-bz-check="${esc(w.id)}" data-tip="${esc(text)}">${esc(text)}</div>` : "";
}

/** Split workers into the four sections. */
export function beeSections(workers = []) {
  const list = Array.isArray(workers) ? workers.filter((w) => w && w.id) : [];
  const queens = list.filter(isQueen);
  const queen = queens.filter((w) => w.status === "working").sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0]
    || [...queens].sort((a, b) => (b.endedAt || b.startedAt || 0) - (a.endedAt || a.startedAt || 0))[0] || null;
  const bees = list.filter((w) => !isQueen(w));
  const queued = bees.filter((w) => w.status === "queued" || w.status === "starting").sort((a, b) => (beeTimeMs(a.queuedAt) || beeTimeMs(a.updatedAt)) - (beeTimeMs(b.queuedAt) || beeTimeMs(b.updatedAt)));
  const buzzing = bees.filter((w) => w.status === "working").sort((a, b) => beeTimeMs(a.startedAt) - beeTimeMs(b.startedAt));
  // v1.2.30: newest first on endedAt || finishedAt || updatedAt || startedAt (ms numbers or ISO strings); ties keep list order
  const finished = bees.filter((w) => FINISHED_STATUSES.includes(w.status)).map((w, i) => [w, beeFinishedMs(w), i])
    .sort((a, b) => b[1] - a[1] || b[2] - a[2]).map((x) => x[0]);
  return { queen, queued, buzzing, finished };
}

/**
 * v2.7.2 Hive Studio: work of the running job that no bee has picked up yet (activeJob.queuedTasks), with its department.
 * A task that already has a queued or buzzing bee is left out, so nothing is listed twice. -> { items, more }
 */
export function studioQueue(studio, workers = []) {
  const job = studio && studio.enabled === true ? studio.activeJob : null;
  const list = Array.isArray(job?.queuedTasks) ? job.queuedTasks.filter((t) => t && t.id) : [];
  const taken = new Set((Array.isArray(workers) ? workers : []).filter((w) => w?.studioTaskId && ["queued", "starting", "working"].includes(w.status)).map((w) => w.studioTaskId));
  const items = list.filter((t) => !taken.has(t.id));
  const depts = new Map((Array.isArray(studio?.departments) ? studio.departments : []).map((d) => [d?.id, d]));
  return { items: items.map((t) => ({ ...t, dept: depts.get(t.deptId) || null })), more: Math.max(0, (Number(job?.queuedTotal) || 0) - list.length) };
}

const fmtDur = (ms) => {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : m ? `${m}m ${String(r).padStart(2, "0")}s` : `${r}s`;
};
const firstLine = (t, n = 90) => { const s = String(t || "").replace(/```[\s\S]*?```/g, " ").replace(/[#*_`>]/g, "").split("\n").map((x) => x.trim()).find(Boolean) || ""; return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
/**
 * v1.2.5 Wave 3: isolated git worktree badge (⎇ hmd/<id>) and, once the bee finished, quick View Diff / Merge /
 * Discard actions. A merged or discarded worktree only shows a muted badge (no actions).
 */
export function worktreeHtml(w, { actions = false } = {}) {
  const wt = w?.worktree;
  if (!wt || !wt.branch) return "";
  const gone = Boolean(w.worktreeRemovedAt); const merged = Boolean(w.worktreeMergedAt);
  const state = gone ? " · discarded" : merged ? " · merged" : "";
  const badge = `<span class="bz-wt${gone || merged ? " done" : ""}" data-tip="Isolated git worktree on branch ${esc(wt.branch)}${state}">⎇ ${esc(wt.branch)}${esc(state)}</span>`;
  if (!actions || gone || w.status === "working") return `<div class="bz-wt-row">${badge}</div>`; // no Merge / Discard mid-run
  const id = esc(wt.ownerId || w.id);
  return `<div class="bz-wt-row">${badge}<span class="bz-wt-acts">`
    + `<button type="button" class="bz-wt-btn" data-wt-diff="${id}" data-tip="View this bee's diff">Diff</button>`
    + (merged ? "" : `<button type="button" class="bz-wt-btn go" data-wt-merge="${id}" data-tip="Merge into the current branch (asks first)">Merge</button>`)
    + `<button type="button" class="bz-wt-btn bad" data-wt-discard="${id}" data-tip="Remove the worktree and its hmd/* branch (asks first)">Discard</button></span></div>`;
}

/** v2.6.0: a finished bee that worked in a Checkpointed project folder: its own before / after file picker (HST-07). */
const snapshotHtml = (w) => (w?.snapshotId ? `<div class="bz-wt-row"><span class="bz-wt-acts"><button type="button" class="bz-wt-btn" data-snap-review="${esc(w.snapshotId)}" data-tip="See what changed while this bee worked and pick files to put back">Review changed files</button></span></div>` : "");

/** v1.3.20/v1.3.33: one subtle escaped line for failover, combined tasks, overlap warnings, or blocked questions. */
function waveNoteHtml(w) {
  const failover = w?.failoverFrom ? `Switched from ${w.failoverFrom}${w.failoverReason ? `: ${w.failoverReason}` : ""}` : "";
  const retry = !failover && w?.retryReason ? `Retried on ${w.providerId || "same model"}: ${w.retryReason}` : "";
  const note = failover || retry || w?.seatNote || w?.overlapWarning || w?.combinedReason || (w?.status === "blocked" && w?.error ? `Blocked: ${w.error}` : "");
  return note ? `<div class="bz-role bz-wait" data-bz-note>${esc(firstLine(note, 90))}</div>` : "";
}

/**
 * v1.2.6: a Direct model chat (thread pinned to one CLI + model, no Queen Bee) gets its own "Direct" tag with the CLI
 * badge, so it never reads as a Hive wave worker. "" for every other bee.
 */
export function directTagHtml(w) {
  if (w?.role !== "direct") return "";
  return `<span class="bz-direct" data-tip="Direct model chat - answers this thread itself, no Queen Bee">${cliIconSvg(cliIconKey(w.providerId || ""), { size: 11 })}Direct</span>`;
}

/** v2.14.0: this run was started with web search on (the chat's own switch). "" for every other bee. */
export function webTagHtml(w) {
  return w?.web === true ? `<span class="bz-web" data-tip="Web search is on for this run. Facts from outside come with a link.">Web on</span>` : "";
}

const STATUS_BADGE = { done: ["ok", "✓", "Done"], failed: ["bad", "✕", "Failed"], blocked: ["bad", "✕", "Blocked"], stopped: ["off", "•", "Stopped"] };

/**
 * Full panel markup. opts: { color(pid), shortName(pid), fmtElapsed(ms), now, finishedOpen, finishedShown, finishedFilter, queuedOpen, activeOpen }.
 * v1.4.0: queuedOpen and activeOpen count only in the grouped panel (`groups`).
 * Live timers carry data-elapsed="<startedAt>" (ticked by the app once a second). v1.2.30: queued + buzzing bees are
 * always rendered in full; finished bees render `finishedShown` cards (default 50) of the (filtered) newest-first list.
 */
export function beesHtml(workers, { color = () => "#f5b942", shortName = (p) => p, fmtElapsed = fmtDur, now = Date.now(), finishedOpen = true, finishedShown = FINISHED_PAGE, finishedFilter = "", queenLabel = "Fable 5.2 High", queenProviderId = "fable", queenEffort = "high", studio = null, groups = null, queuedOpen = true, activeOpen = true } = {}) {
  // v2.14.0: in the grouped panel the pinned Queen is the open chat's own, never the one of another project
  const { queen, queued, buzzing, finished } = beeSections(groups ? (Array.isArray(workers) ? workers : []).filter((w) => !isQueen(w) || (w?.threadId || null) === (groups.threadId || null)) : workers);
  const pill = (w, pid, label) => `<span class="bz-pill" style="--bc:${esc(color(pid))}"${w?.routingReason ? ` data-tip="${esc(w.routingReason)}"` : ""}>${esc(label || modelLabel(w, shortName))}</span>`;
  const head = (key, n) => `<div class="bz-sec-h" data-sec-h="${key}">${esc(SECTION_LABELS[key])}${n == null ? "" : ` <span class="bz-n">(${n})</span>`}</div>`;

  // 1. Queen Bee (v2.5.4: displays the configured / active Deep Queen model, falling back to legacy label for old callers)
  const qPid = queenProviderId || "fable";
  const qColor = color(qPid);
  const qLabel = queenLabel || "Fable 5.2 High";
  const qEffort = queen?.effort || queenEffort || "high";
  let queenCard;
  if (queen && queen.status === "working") {
    queenCard = `<div class="bz-card bz-queen working" style="--bc:${esc(qColor)}" data-id="${esc(queen.id)}" data-tip="Inspect ${esc(beeDisplayName(queen))}">
      <div class="bz-av">${beeSprite(qColor, { size: 32, crown: true })}${effortChevrons(qEffort)}</div>
      <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(queen))}</span>${webTagHtml(queen)}${lightningTagHtml(queen.serviceTier)}${pill(queen, qPid, qLabel)}</div>
      <div class="bz-role">${esc(firstLine(queen.task && queen.task !== "queen" ? queen.task : "Reviewing worker results & escalations"))}</div></div>
      <div class="bz-right"><span class="bz-time" data-elapsed="${esc(queen.startedAt || "")}">${queen.startedAt ? esc(fmtElapsed(now - queen.startedAt)) : ""}</span><span class="bz-sub">reviewing</span></div></div>`;
  } else {
    const idleFrom = queen?.endedAt || null;
    queenCard = `<div class="bz-card bz-queen standby" style="--bc:${esc(qColor)}"${queen ? ` data-id="${esc(queen.id)}" data-tip="Inspect ${esc(beeDisplayName(queen))}"` : ""}>
      <div class="bz-av">${beeSprite(qColor, { size: 32, crown: true })}${effortChevrons(queenEffort || "high")}</div>
      <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(queen))}</span>${pill(queen, qPid, qLabel)}</div>
      <div class="bz-role">${queen ? `Standby · last review ${esc(queen.status || "done")} — wakes on wave sign-off or escalation` : "Standby — wakes on wave sign-off & escalation only"}</div></div>
      <div class="bz-right">${idleFrom ? `<span class="bz-time" data-elapsed="${esc(idleFrom)}">${esc(fmtElapsed(now - idleFrom))}</span>` : `<span class="bz-time">—</span>`}<span class="bz-sub">idle</span></div></div>`;
  }

  // 2. Queued (v2.7.2: with Studio on also the job's waiting tasks and departments)
  const waiting = studioQueue(studio, workers); const waitingN = waiting.items.length + waiting.more;
  const waitingHtml = waiting.items.map((t) => `<div class="bz-card queued" data-studio-task="${esc(t.id)}"${t.dept ? ` data-dept-open="${esc(t.dept.id)}" data-tip="Open ${esc(t.dept.name)} in the Hive View"` : ""}>
        <div class="bz-av" aria-hidden="true">${esc(t.dept?.icon || "🐝")}</div>
        <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(t.dept?.name || "Department")}</span></div>
        <div class="bz-role">${esc(firstLine([t.name, t.title].filter(Boolean).join(": ")) || "Task")}</div>
        <div class="bz-role bz-wait">${t.kind === "department" ? "Waiting for another department" : "Waiting for its turn"}</div></div></div>`).join("") + (waiting.more ? `<div class="bz-empty slim">+${waiting.more} more waiting</div>` : "");
  const queuedCard = (w, where = "") => `<div class="bz-card queued" style="--bc:${esc(color(w.providerId))}" data-id="${esc(w.id)}" data-tip="Inspect ${esc(beeDisplayName(w))} · ${esc(w.id)}">
        <div class="bz-av">${beeSprite(color(w.providerId), { size: 26 })}${effortChevrons(w.effort)}</div>
        <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(w))}</span>${directTagHtml(w)}${pill(w, w.providerId)}</div>
        ${where}<div class="bz-role bz-wait">${esc(firstLine(w.waitReason || w.error || "Waiting for a free worker slot", 180))}</div></div>
        <div class="bz-right"><button type="button" class="bz-btn bz-cancel" data-cancel="${esc(w.id)}" aria-label="Cancel queued bee" data-tip="Cancel this queued bee">×</button></div></div>`;
  const queuedHtml = queued.length || waitingN
    ? `<div class="bz-list">${queued.map((w) => queuedCard(w)).join("")}${waitingHtml}</div>`
    : `<div class="bz-empty slim">No bees queued.</div>`;

  // 3. Buzzing now
  const buzzCard = (w) => `<div class="bz-card working${w.stopping ? " stopping" : ""}" style="--bc:${esc(color(w.providerId))}" data-id="${esc(w.id)}" data-tip="Inspect ${esc(beeDisplayName(w))} · ${esc(w.id)}">
        <div class="bz-av">${beeSprite(color(w.providerId), { size: 30 })}${effortChevrons(w.effort)}</div>
        <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(w))}</span>${directTagHtml(w)}${webTagHtml(w)}${lightningTagHtml(w.serviceTier)}${pill(w, w.providerId)}</div>
        <div class="bz-role">${esc(firstLine(w.task))}</div>${waveNoteHtml(w)}<div class="bz-live" data-bz-live="${esc(w.id)}" aria-live="off">${esc(sanitizeActivityText(w.lastActivityText) || "Working…")}</div>${beeIdleHtml(w, now)}${beeCheckHtml(w)}${worktreeHtml(w)}</div>
        <div class="bz-right"><span class="bz-time" data-elapsed="${esc(w.startedAt || "")}">${w.startedAt ? esc(fmtElapsed(now - w.startedAt)) : ""}</span>${w.stopping ? `<button type="button" class="bz-btn bz-stop" data-stop="${esc(w.id)}" aria-label="Stopping ${esc(beeDisplayName(w))}" data-tip="Stopping…" disabled>…</button>` : `<button type="button" class="bz-btn bz-stop" data-stop="${esc(w.id)}" aria-label="Stop ${esc(beeDisplayName(w))}" data-tip="Stop this worker">■</button>`}</div></div>`;
  const buzzHtml = buzzing.length
    ? `<div class="bz-list">${buzzing.map(buzzCard).join("")}</div>`
    : `<div class="bz-empty">No worker bees buzzing right now.</div>`;

  const finCard = (w) => {
    const [cls, mark, label] = STATUS_BADGE[w.status] || STATUS_BADGE.stopped;
    const t0 = beeTimeMs(w.startedAt); const t1 = beeTimeMs(w.endedAt) || beeTimeMs(w.finishedAt);
    const d = t0 && t1 && t1 >= t0 ? fmtDur(t1 - t0) : "—";
    return `<div class="bz-card fin ${esc(w.status)}" style="--bc:${esc(color(w.providerId))}" data-id="${esc(w.id)}" data-tip="Open ${esc(beeDisplayName(w))} in the Inspector · ${esc(w.id)}">
        <div class="bz-av"><span class="bz-badge-wrap">${beeSprite(color(w.providerId), { size: 24 })}<span class="bz-badge ${cls}" title="${label}">${mark}</span></span>${effortChevrons(w.effort)}</div>
        <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(w))}</span>${directTagHtml(w)}${lightningTagHtml(w.serviceTier)}<span class="bz-dur">${esc(d)}</span></div>
        <div class="bz-row"><span class="bz-role">${esc(firstLine(w.summary || w.output || w.error || w.task, 70))}</span>${pill(w, w.providerId)}</div>${waveNoteHtml(w)}${worktreeHtml(w, { actions: true })}${snapshotHtml(w)}</div></div>`;
  };

  // 4. Finished (collapsible grid, paginated; counts are always over the whole history)
  const q = String(finishedFilter || "").trim();
  const matched = q ? finished.filter((w) => beeMatches(w, q)) : finished;
  const want = Number(finishedShown);
  const limit = want === Infinity ? Infinity : Math.max(FINISHED_PAGE, Number.isFinite(want) ? Math.floor(want) : FINISHED_PAGE);
  const shown = matched.slice(0, limit);
  const remaining = matched.length - shown.length;
  const tally = finishedTally(finished);
  const tallyHtml = finished.length ? `<div class="bz-tally" data-bz-tally>${[["done", "ok", "✓", "Done"], ["failed", "bad", "✕", "Failed"], ["blocked", "bad", "✕", "Blocked"], ["stopped", "off", "•", "Stopped"]]
    .filter(([k]) => tally[k]).map(([k, cls, mark, label]) => `<span class="bz-tl ${cls}" data-tally="${k}">${mark} ${label} (${tally[k]})</span>`).join("")}</div>` : "";
  const filterHtml = finished.length > FINISHED_FILTER_MIN || q
    ? `<div class="bz-filter"><input type="search" class="bz-filter-in" data-bz-filter placeholder="Filter ${finished.length} finished bees…" aria-label="Filter finished bees" value="${esc(q)}" spellcheck="false" autocomplete="off">${q ? `<span class="bz-filter-n" data-bz-matches="${matched.length}">${matched.length} match${matched.length === 1 ? "" : "es"}</span>` : ""}</div>` : "";
  if (groups) {
    // v1.1.4 (BEE-02): with older bees that are only counted, the field says how many it can really look through
    const listedFilter = n0(groups.dropped) ? filterHtml.replace(`placeholder="Filter ${finished.length} finished bees…"`, `placeholder="Filter the ${finished.length} listed bees…"`) : filterHtml;
    return groupedHtml({ groups, studio, workers, queen, queued, buzzing, finished, matched, q, limit, queuedOpen, activeOpen, finishedOpen, tallyHtml, filterHtml: listedFilter, queenCard, queuedCard, buzzCard, finCard, color, shortName, now });
  }
  const step = Math.min(FINISHED_PAGE, remaining);
  const moreHtml = remaining > 0 ? `<div class="bz-more" data-bz-more><button type="button" class="bz-more-btn" data-more-finished data-tip="Render the next ${step} finished bees">Show ${step} more <span class="bz-more-n">(${remaining} remaining)</span></button>`
    + `<button type="button" class="bz-more-all" data-all-finished data-tip="Render every finished bee (${matched.length})">Show all</button></div>`
    : shown.length > FINISHED_PAGE ? `<div class="bz-more" data-bz-more><button type="button" class="bz-more-all" data-less-finished data-tip="Back to the newest ${FINISHED_PAGE}">Show fewer</button></div>` : "";
  const finHtml = !finished.length ? `<div class="bz-empty slim">Nothing finished yet.</div>`
    : !finishedOpen ? ""
    : !matched.length ? `${tallyHtml}${filterHtml}<div class="bz-empty slim">No finished bees match “${esc(q)}”.</div>`
    : `${tallyHtml}${filterHtml}<div class="bz-grid" data-bz-shown="${shown.length}">${shown.map(finCard).join("")}</div>${moreHtml}`;

  // v2.6.0 Hive Studio: null / OFF adds nothing at all, so the panel stays byte-identical to v2.5.4
  const hs = studio && studio.enabled === true ? studio : null;
  return (hs ? `<div class="bz-scroll" data-bz-scroll>${studioHeadHtml(hs)}` : "")
    + `<section class="bz-sec" data-sec="queen">${head("queen", null)}${queenCard}</section>`
    + (hs ? studioDepartmentsHtml(hs, { workers, color, shortName }) : "")
    + `<section class="bz-sec" data-sec="queued">${head("queued", queued.length + waitingN)}${queuedHtml}</section>`
    + `<section class="bz-sec" data-sec="buzzing">${head("buzzing", buzzing.length)}${buzzHtml}</section>`
    + `<section class="bz-sec${finishedOpen ? "" : " closed"}" data-sec="finished"><button type="button" class="bz-sec-h bz-sec-toggle" data-sec-h="finished" data-toggle-finished aria-expanded="${finishedOpen}" data-tip="${finishedOpen ? "Collapse" : "Expand"} finished bees"><span class="bz-caret" aria-hidden="true">${finishedOpen ? "▾" : "▸"}</span> ${esc(SECTION_LABELS.finished)} <span class="bz-n">(${finished.length})</span></button>${finHtml}</section>`
    + (hs ? "</div>" : "")
    + beesStripHtml({ queen, queued, waiting: waitingN, buzzing, finished, studioActive: hs ? busyDepts(hs.departments).length : null });
}

/** v1.2.30: the one-row summary the Bees panel collapses to in its ultra-thin density (CSS shows it only there). */
export function beesStripHtml({ queen = null, queued = [], waiting = 0, buzzing = [], finished = [], studioActive = null } = {}) {
  const busy = queen && queen.status === "working";
  const part = (k, n, label) => `<span class="bz-st" data-st="${k}"><b>${n}</b> ${label}</span>`;
  return `<div class="bz-strip" data-bz-strip data-tip="Bees: Queen ${busy ? "reviewing" : "on standby"} · ${queued.length + waiting} queued · ${buzzing.length} buzzing · ${finished.length} done — drag the pane taller for the full view">`
    + `<span class="bz-st bz-st-queen${busy ? " busy" : ""}" data-st="queen"><span aria-hidden="true">👑</span> Queen ${busy ? "Reviewing" : "Standby"}</span>`
    + (studioActive == null ? "" : `<span class="bz-st-sep" aria-hidden="true">·</span><span class="bz-st bz-st-studio" data-st="studio"><span aria-hidden="true">⬢</span> <b>${studioActive}</b> Active</span>`)
    + `<span class="bz-st-sep" aria-hidden="true">·</span>${part("queued", queued.length + waiting, "Queued")}`
    + `<span class="bz-st-sep" aria-hidden="true">·</span>${part("buzzing", buzzing.length, "Buzzing")}`
    + `<span class="bz-st-sep" aria-hidden="true">·</span>${part("done", finished.length, "Done")}</div>`;
}

/** Model pill text: provider short name + effort ("Astra High"), or the worker's own model label. */
export function modelLabel(w, shortName = (p) => p) {
  if (!w) return "";
  // v1.2.6: a Direct chat shows the exact pinned model ("Sonnet 5.5 Med"), not just the seat name
  const base = (w.role === "direct" && w.modelLabel) || shortName(w.providerId || "") || w.model || "";
  const eff = { low: "Low", medium: "Med", high: "High", xhigh: "XHigh", max: "Max", ultra: "Ultra" }[w.effort] || "";
  return eff ? `${base} ${eff}` : base;
}

// ================================================================== v2.6.0 Hive Studio (departments inside the Bees panel)
/** Show the department search box once a project has more than this many departments. */
export const DEPT_SEARCH_MIN = 8;
const DEPT_ACTIVE = new Set(["planning", "working", "reviewing", "climb", "blocked"]);
const DEPT_BUSY = new Set(["planning", "working", "reviewing", "climb"]);
/** The line of an open department nobody works in. "Working…" is only for busy ones. */
const DEPT_LINE = Object.freeze({ blocked: "Blocked — needs attention.", failed: "Last job failed", paused: "Paused", done: "Finished", queued: "Waiting to start.", idle: "Nothing running in this department." });
const n0 = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
const cleanDepts = (list) => (Array.isArray(list) ? list.filter((d) => d && d.id && !d.archivedAt && d.archived !== true) : []);

/** Is a department doing (or stuck on) something right now? */
export const isDeptActive = (d) => Boolean(d) && (DEPT_ACTIVE.has(d.status) || n0(d.activeWorkerCount) > 0);
export const activeDepts = (list) => cleanDepts(list).filter(isDeptActive);
/** v1.1.4 (BEE-02): is somebody working in it right now? A blocked department is not: isDeptActive keeps it in front, lit and out of the Idle filter, and every counter names it on its own. */
export const isDeptBusy = (d) => Boolean(d) && (DEPT_BUSY.has(d.status) || n0(d.activeWorkerCount) > 0);
export const busyDepts = (list) => cleanDepts(list).filter(isDeptBusy);
const deptQueued = (d) => !isDeptActive(d) && n0(d.totalTaskCount) > n0(d.doneTaskCount) && d.status !== "done";
/** 0 blocked · 1 active · 2 failed (needs a look) · 3 queued work · 4 pinned · 5 idle */
export function deptRank(d) {
  if (d.status === "blocked") return 0;
  if (isDeptActive(d)) return 1;
  if (d.status === "failed") return 2;
  if (deptQueued(d) || d.status === "paused") return 3;
  return d.pinned ? 4 : 5;
}
/** Active / blocked first, then queued, pinned, idle; the user's own order inside each group. Archived ones are left out. */
export function sortDepts(list) {
  return cleanDepts(list).map((d, i) => [d, i]).sort((a, b) => deptRank(a[0]) - deptRank(b[0]) || (Number(a[0].sort) || 0) - (Number(b[0].sort) || 0) || a[1] - b[1]).map((x) => x[0]);
}
/** Every word must appear in the department's name, scope, folders or current task. */
export function deptMatches(d, q) {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [d?.name, d?.scope, d?.currentTask, ...(Array.isArray(d?.owns) ? d.owns : [])].filter((x) => typeof x === "string").join("\n").toLowerCase();
  return words.every((w) => hay.includes(w));
}
/** The climb that belongs to a department (jobs without a deptId only match a department that is climbing itself). */
export function deptClimb(d, job) {
  const c = job?.climb;
  if (!c || !d) return null;
  return c.deptId ? (c.deptId === d.id ? c : null) : d.status === "climb" ? c : null;
}
/** One plain status line for a department: { key, label }. */
export function deptStatus(d, job = null) {
  const bees = n0(d?.activeWorkerCount); const tail = bees ? ` · ${bees} ${bees === 1 ? "bee" : "bees"}` : "";
  const key = d?.status || "idle";
  if (d?.waitingFor && !bees && key !== "climb") return { key: "queued", label: "Waiting" }; // v2.12.2 (HST-18): never "Working" while its bee may not start
  if (key === "climb") { const c = deptClimb(d, job); return { key, label: c && n0(c.maxAttempts) ? `🍯 Climb ${n0(c.attempt)}/${n0(c.maxAttempts)}` : "🍯 Climb" }; }
  const label = { planning: "Planning", working: `Working${tail}`, reviewing: "Reviewing", blocked: "Blocked", failed: "Failed", paused: "Paused", done: "Done" }[key];
  if (label) return { key, label };
  return bees ? { key: "working", label: `Working${tail}` } : deptQueued(d) ? { key: "queued", label: `Queued · ${n0(d.totalTaskCount) - n0(d.doneTaskCount)}` } : { key: "idle", label: "Idle" };
}

const ENDED = new Set(["done", "failed", "stopped", "cancelled", "finished", "parked", "paused_on_restart", "interrupted", "orphaned"]);
/** Is this climb / marathon still going (not finished, not merely proposed)? */
export const isRunLive = (r) => Boolean(r) && !ENDED.has(r.status) && !r.awaitingArm;

/** Header status pill + a slim, read-only line per running Honey Climb / Ever-Buzz. Status only: nothing here arms a run. */
export function studioHeadHtml(studio) {
  const job = studio.activeJob || null; const active = busyDepts(studio.departments).length;
  const idleOf = (status) => cleanDepts(studio.departments).filter((d) => d.status === status && !isDeptBusy(d)).length;
  const rest = ["blocked", "failed", "paused"].map((k) => [idleOf(k), k]).filter(([n]) => n).map(([n, k]) => ` · ${n} ${k}`).join("");
  const lines = [];
  const stop = (kind, id, after) => `<span class="bz-hs-acts"><button type="button" class="bz-hs-btn" data-job-stop="after_cycle" data-run-kind="${kind}" data-run-id="${esc(id)}"${after ? " disabled" : ""}>${after ? "Stopping after this cycle" : "Stop after this cycle"}</button><button type="button" class="bz-hs-btn bad" data-job-stop="now" data-run-kind="${kind}" data-run-id="${esc(id)}">Stop job now</button></span>`;
  const eb = job?.everBuzz; const c = job?.climb;
  if (isRunLive(eb)) lines.push(`<div class="bz-hs-line" data-bz-everbuzz><span class="bz-hs-txt"><b>🐝 Ever-Buzz (∞)</b> · Cycle ${n0(eb.cycle)}/${n0(eb.maxCycles)}${eb.resting ? " · Resting (0 tokens)" : ""}</span>${stop("ever_buzz", eb.runId, eb.stopAfterCycle)}</div>`);
  if (isRunLive(c)) lines.push(`<div class="bz-hs-line" data-bz-climb><span class="bz-hs-txt"><b>🍯 Honey Climb</b> · Attempt ${n0(c.attempt)}/${n0(c.maxAttempts)}</span>${isRunLive(eb) ? "" : stop("honey_climb", c.runId, c.stopAfterCycle)}</div>`);
  return `<div class="bz-hs" data-bz-studio><span class="bz-hs-pill${active ? " on" : ""}" data-bz-studio-pill>⬢ Studio · ${active} active${rest}</span>${lines.join("")}</div>`;
}

/** One department as an expandable row. `bees: false` leaves its bees out, because their cards stand right below it. */
export function deptRowHtml(d, studio, { workers = [], color = () => "#f5b942", shortName = (p) => p, bees: listBees = true } = {}) {
  const job = studio.activeJob || null; const open = new Set(studio.openDepts || []);
  const st = deptStatus(d, job); const on = open.has(d.id);
  const bees = on && listBees ? (Array.isArray(workers) ? workers : []).filter((w) => w && w.deptId === d.id && (w.status === "working" || w.status === "queued")) : [];
  const total = n0(d.totalTaskCount);
  const body = !on ? "" : `<div class="bz-dept-b">`
    + `<div class="bz-dept-task">${esc(d.waitingFor ? firstLine(d.waitingFor, 180) : isDeptBusy(d) ? firstLine(d.currentTask) || "Working…" : DEPT_LINE[st.key] || DEPT_LINE.idle)}</div>`
    + bees.map((w) => `<button type="button" class="bz-dept-bee" data-dept-bee="${esc(w.id)}" style="--bc:${esc(color(w.providerId))}">${beeSprite(color(w.providerId), { size: 18 })}<span>${esc(beeDisplayName(w))}</span><small>${esc(modelLabel(w, shortName))}</small></button>`).join("")
    + `<div class="bz-dept-meta">${total ? `<span>🌼 ${n0(d.doneTaskCount)}/${total}</span>` : ""}<span>${n0(d.memoryCount)} memories</span><button type="button" class="bz-hs-btn" data-dept-open="${esc(d.id)}">Open room</button><button type="button" class="bz-hs-btn" data-dept-peek="${esc(d.id)}">Peek thread</button></div></div>`;
  return `<div class="bz-dept hs-${esc(st.key)}" data-dept="${esc(d.id)}"><button type="button" class="bz-dept-h" data-dept-toggle="${esc(d.id)}" aria-expanded="${on}"><span class="bz-caret" aria-hidden="true">${on ? "▾" : "▸"}</span><span class="bz-dept-ico" aria-hidden="true">${esc(d.icon || "🐝")}</span><span class="bz-dept-name">${esc(d.name)}</span><span class="bz-dept-st" data-dept-status="${esc(st.key)}">${esc(st.label)}</span></button>${body}</div>`;
}

/**
 * The expandable DEPARTMENTS section. studio: { enabled, departments, activeJob, openDepts: Set | [], idleOpen, query }.
 * Buttons only (<button aria-expanded>), never a <select>; expand state lives in the caller so re-renders keep it.
 */
export function studioDepartmentsHtml(studio, { workers = [], color = () => "#f5b942", shortName = (p) => p } = {}) {
  const all = sortDepts(studio.departments); const q = String(studio.query || "").trim();
  const row = (d) => deptRowHtml(d, studio, { workers, color, shortName });
  const skip = new Set(studio.skipDepts || []); // v2.14.0: these already stand above, with their bees
  const shown = all.filter((d) => deptMatches(d, q) && !skip.has(d.id));
  const front = q ? shown : shown.filter((d) => deptRank(d) < 5); const idle = q ? [] : shown.filter((d) => deptRank(d) === 5);
  const search = all.length > DEPT_SEARCH_MIN || q ? `<div class="bz-filter"><input type="search" class="bz-filter-in" data-dept-filter placeholder="Filter ${all.length} departments…" aria-label="Filter departments" value="${esc(studio.query || "")}" spellcheck="false" autocomplete="off"></div>` : "";
  const idleOpen = Boolean(studio.idleOpen);
  const list = !all.length ? `<div class="bz-empty slim">No departments yet. <button type="button" class="bz-more-all" data-studio-setup>Open Studio Setup</button></div>`
    : (front.length ? `<div class="bz-depts">${front.map(row).join("")}</div>` : q ? `<div class="bz-empty slim">No department matches “${esc(q)}”.</div>` : "")
      + (idle.length ? `<button type="button" class="bz-dept-idle" data-dept-idle aria-expanded="${idleOpen}"><span class="bz-caret" aria-hidden="true">${idleOpen ? "▾" : "▸"}</span> Idle departments (${idle.length})</button>${idleOpen ? `<div class="bz-depts">${idle.map(row).join("")}</div>` : ""}` : "");
  return `<section class="bz-sec" data-sec="departments"><div class="bz-sec-h" data-sec-h="departments">DEPARTMENTS <span class="bz-n">(${all.length})</span></div>${search}${list}</section>`;
}

// ================================================================== v2.14.0 Bees grouped by Project > Department (BEE-01)
/** Group key of bees whose chat has no project. */
export const NO_PROJECT = "none";
/** A failed bee keeps its project's warning badge for this long. */
export const FAIL_BADGE_MS = 30 * 60_000;
export const GROUP_LABELS = Object.freeze({ queen: "Queen Bee", queued: "Queued Bees", buzzing: "Active Bees", finished: "Finished Bees" });
export const PINNED_KEY = "hmd_bees_pinned";

/**
 * Which project groups are open. The open chat's project and the pinned ones are; a click on a heading overrides that
 * until the next chat is opened (follow()). Only the pinned ids are saved.
 */
export function createBeeGroups({ storage = null } = {}) {
  let active = NO_PROJECT;
  let pinned = new Set();
  const manual = { active: new Map(), finished: new Map() };
  try {
    const list = JSON.parse(storage?.getItem(PINNED_KEY) || "[]");
    if (Array.isArray(list)) pinned = new Set(list.filter((x) => typeof x === "string" && x).slice(0, 200));
  } catch { /* unreadable: nothing is pinned */ }
  const save = () => {
    try {
      if (pinned.size) storage?.setItem(PINNED_KEY, JSON.stringify([...pinned])); else storage?.removeItem(PINNED_KEY);
    } catch { /* storage blocked */ }
  };
  const isOpen = (pid, band = "active") => manual[band].get(pid) ?? (pid === active || (band === "active" && pinned.has(pid)));
  return {
    follow(projectId) { active = projectId || NO_PROJECT; manual.active.clear(); manual.finished.clear(); },
    isOpen,
    toggle(pid, band = "active") { manual[band].set(pid, !isOpen(pid, band)); },
    isPinned: (pid) => pinned.has(pid),
    /** known: the project ids that still exist; pins of deleted projects are dropped on the way. */
    togglePin(pid, known = null) {
      if (known) pinned = new Set([...pinned].filter((x) => x === NO_PROJECT || x === pid || known.includes(x)));
      if (!pinned.delete(pid)) { pinned.add(pid); manual.active.delete(pid); }
      save();
    },
    active: () => active,
    pinned: () => [...pinned],
  };
}

/**
 * Project and department of any bee: { pid, pname, did, dname }. A department names its own project, because the Lead chats of
 * a department are never sent to the page (HST-06). summaries: state.studioSummary.
 */
export function beePlacer({ projects = [], threads = [], summaries = {} } = {}) {
  const names = new Map((projects || []).filter((p) => p?.id).map((p) => [p.id, p.name || "Project"]));
  const chats = new Map((threads || []).filter((t) => t?.id).map((t) => [t.id, t.projectId || null]));
  const depts = new Map();
  for (const [pid, s] of Object.entries(summaries || {})) for (const d of Array.isArray(s?.departments) ? s.departments : []) if (d?.id) depts.set(d.id, { pid, name: d.name || "Department" });
  return (w) => {
    const d = w?.deptId ? depts.get(w.deptId) : null;
    const id = [d?.pid, chats.get(w?.threadId), w?.worktree?.projectId, w?.projectId].find((x) => x && names.has(x));
    return { pid: id || NO_PROJECT, pname: id ? names.get(id) : "No project", did: w?.deptId || "", dname: w?.deptId ? d?.name || "Department" : "" };
  };
}

const isStalledBee = (w, now) => {
  const at = Number(w?.lastActivityAt) || Number(w?.startedAt) || 0;
  return w?.status === "working" && at > 0 && activityTiming({ startedAt: Number(w.startedAt) || at, lastActivityAt: at }, now, Number(w.stallAfterSec) > 0 ? Number(w.stallAfterSec) : WORKER_STALL_SEC).stalled;
};
/** Failed or blocked by itself a short while ago; a bee the user stopped is no warning. */
const isFreshFailure = (w, now) => (w?.status === "failed" || w?.status === "blocked") && !w.stoppedByUser && beeFinishedMs(w) > now - FAIL_BADGE_MS;
/** Changes when a project's warning badge would: the 1 s tick compares it, so a folded project shows a stall at once. */
export function beeWarnKey(workers = [], now = Date.now()) {
  return (Array.isArray(workers) ? workers : []).filter((w) => w && !isQueen(w) && (isStalledBee(w, now) || isFreshFailure(w, now))).map((w) => w.id).join(",");
}

/** Bees -> Map(pid -> { pid, pname, bees, depts: Map(did -> { did, dname, bees }) }), direct bees under did "". */
export function groupBees(list, place) {
  const out = new Map();
  for (const w of list) {
    const at = place(w);
    let g = out.get(at.pid);
    if (!g) out.set(at.pid, (g = { pid: at.pid, pname: at.pname, bees: [], depts: new Map() }));
    g.bees.push(w);
    let d = g.depts.get(at.did);
    if (!d) g.depts.set(at.did, (d = { did: at.did, dname: at.dname, bees: [] }));
    d.bees.push(w);
  }
  return out;
}
/** Direct bees first, then the departments in the order their first bee came. */
const deptOrder = (g) => [...g.depts.values()].sort((a, b) => (a.did ? 1 : 0) - (b.did ? 1 : 0));
const PIN_ICON = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M6 2h4l-.6 4.2L12 9H4l2.6-2.8zM8 9v5"/></svg>`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The four bands of the panel. groups: { view: createBeeGroups(), threadId, projects, threads, summaries, dropped, studioOn(pid) }.
 * Folded projects and closed bands render no bee at all, so hundreds of finished bees cost one heading.
 */
function groupedHtml({ groups, studio, workers, queen, queued, buzzing, finished, matched, q, limit, queuedOpen = true, activeOpen = true, finishedOpen, tallyHtml, filterHtml, queenCard, queuedCard, buzzCard, finCard, color, shortName, now }) {
  const { view } = groups;
  const place = beePlacer(groups);
  const order = new Map((groups.projects || []).map((p, i) => [p.id, i]));
  const byProject = (a, b) => (a.pid === NO_PROJECT ? 1 : 0) - (b.pid === NO_PROJECT ? 1 : 0) || (order.get(a.pid) ?? 1e9) - (order.get(b.pid) ?? 1e9);
  /** v1.4.0: a band that folds. Closed, its html is empty and the heading stands alone. */
  const band = (key, what, n, open, html, warn = "") => `<section class="bz-sec${open ? "" : " closed"}" data-sec="${key}"><button type="button" class="bz-sec-h bz-sec-toggle" data-sec-h="${key}" data-toggle-band="${key}" data-bz-keep="${key}" aria-expanded="${open}" data-tip="${open ? "Close" : "Open"} the list of ${what} bees"><span class="bz-caret" aria-hidden="true">${open ? "▾" : "▸"}</span> ${GROUP_LABELS[key]} <span class="bz-n">(${n})</span>${warn}</button>${html}</section>`;
  const where = (at) => `<div class="bz-where">${esc(at.dname ? `${at.pname} / ${at.dname}` : at.pname)}</div>`;
  const hs = studio && studio.enabled === true ? studio : null;
  const activePid = view.active();

  // Queued Bees: every project, so a waiting bee is never hidden in a folded one
  const waiting = Object.entries(groups.summaries || {}).filter(([pid]) => order.has(pid) && (typeof groups.studioOn !== "function" || groups.studioOn(pid)))
    .map(([pid, s]) => ({ pid, pname: groups.projects[order.get(pid)].name || "Project", ...studioQueue({ enabled: true, departments: s?.departments, activeJob: s?.activeJob }, workers) }));
  const waitingN = waiting.reduce((n, x) => n + x.items.length + x.more, 0);
  const waitingHtml = waiting.map((x) => x.items.map((t) => `<div class="bz-card queued" data-studio-task="${esc(t.id)}"${t.dept && x.pid === activePid ? ` data-dept-open="${esc(t.dept.id)}" data-tip="Open ${esc(t.dept.name)} in the Hive View"` : ""}>
        <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(firstLine([t.name, t.title].filter(Boolean).join(": ")) || "Task")}</span></div>
        ${where({ pname: x.pname, dname: t.dept?.name || "Department" })}<div class="bz-role bz-wait">${t.kind === "department" ? "Waiting for another department" : "Waiting for its turn"}</div></div></div>`).join("")
    + (x.more ? `<div class="bz-empty slim">+${x.more} more waiting in ${esc(x.pname)}</div>` : "")).join("");
  const queuedHtml = !queuedOpen ? "" : queued.length || waitingN ? `<div class="bz-list">${queued.map((w) => queuedCard(w, where(place(w)))).join("")}${waitingHtml}</div>` : `<div class="bz-empty slim">No bees are waiting.</div>`;

  // Active Bees: Project > Department
  const live = groupBees(buzzing, place);
  const failed = new Map();
  for (const w of finished) if (isFreshFailure(w, now)) { const at = place(w); failed.set(at.pid, { ...at, n: (failed.get(at.pid)?.n || 0) + 1 }); }
  const empty = (at) => ({ pid: at.pid, pname: at.pname, bees: [], depts: new Map() });
  for (const at of failed.values()) if (!live.has(at.pid)) live.set(at.pid, empty(at));
  if (hs && order.has(activePid) && !live.has(activePid)) live.set(activePid, empty({ pid: activePid, pname: groups.projects[order.get(activePid)].name || "Project" }));
  const projectHtml = (g) => {
    const open = view.isOpen(g.pid); const pinned = view.isPinned(g.pid); const id = esc(g.pid);
    const stalled = g.bees.filter((w) => isStalledBee(w, now)).length; const bad = failed.get(g.pid)?.n || 0;
    const warn = (bad ? `<span class="bz-proj-warn bad" data-proj-warn="failed" data-tip="Failed in the last 30 minutes. See Finished Bees.">${bad} failed</span>` : "")
      + (stalled ? `<span class="bz-proj-warn" data-proj-warn="stalled" data-tip="No sign of life for a while">${stalled} stalled</span>` : "");
    let body = "";
    if (open) {
      const mine = hs && g.pid === activePid ? hs : null;
      const known = new Map((mine?.departments || []).filter((d) => d?.id).map((d) => [d.id, d]));
      const shown = [];
      const parts = deptOrder(g).map((d) => {
        const cards = `<div class="bz-list">${d.bees.map(buzzCard).join("")}</div>`;
        if (!d.did) return cards;
        const real = known.get(d.did);
        if (real) shown.push(d.did);
        return `<div class="bz-dgroup" data-bz-dept="${esc(d.did)}">${real ? deptRowHtml(real, mine, { workers, color, shortName, bees: false }) : `<div class="bz-dsub">${esc(d.dname)} <span class="bz-n">(${d.bees.length})</span></div>`}${cards}</div>`;
      });
      body = `<div class="bz-proj-b">${mine ? studioHeadHtml(mine) : ""}${parts.join("") || `<div class="bz-empty slim">No bees are working here right now.</div>`}${mine ? studioDepartmentsHtml({ ...mine, skipDepts: shown }, { workers, color, shortName }) : ""}</div>`;
    }
    return `<div class="bz-proj${open ? " open" : ""}" data-bz-proj="${id}"><div class="bz-proj-h"><button type="button" class="bz-proj-t" data-proj-toggle="${id}" data-bz-keep="proj:${id}" aria-expanded="${open}"><span class="bz-caret" aria-hidden="true">${open ? "▾" : "▸"}</span><span class="bz-proj-name">${esc(g.pname)}</span>${warn}<span class="bz-proj-n${g.bees.length ? " on" : ""}">${g.bees.length} working</span></button>`
      + `<button type="button" class="bz-pin${pinned ? " on" : ""}" data-proj-pin="${id}" data-bz-keep="pin:${id}" aria-pressed="${pinned}" aria-label="${pinned ? "Unpin" : "Keep open"}: ${esc(g.pname)}" data-tip="${pinned ? "Pinned open. Click to unpin." : "Keep this project open when you switch chats"}">${PIN_ICON}</button></div>${body}</div>`;
  };
  // v1.4.0: closed, the heading says what the project rows would have said
  const failedN = [...failed.values()].reduce((n, x) => n + x.n, 0); const stalledN = buzzing.filter((w) => isStalledBee(w, now)).length;
  const activeWarn = activeOpen ? "" : (failedN ? ` <span class="bz-proj-warn bad" data-sec-warn="failed" data-tip="Failed in the last 30 minutes. Open the list to see where.">${failedN} failed</span>` : "")
    + (stalledN ? ` <span class="bz-proj-warn" data-sec-warn="stalled" data-tip="No sign of life for a while">${stalledN} stalled</span>` : "");
  const activeHtml = !activeOpen ? "" : live.size ? [...live.values()].sort(byProject).map(projectHtml).join("") : `<div class="bz-empty">No bees are working right now.</div>`;

  // Finished Bees: one archive for every project, drawn only as far as it is opened
  const older = n0(groups.dropped); const total = finished.length + older; // older: only counted, their records are gone
  const olderHtml = older ? `<div class="bz-empty slim" data-bz-older>${plural(older, "older bee")} ${older === 1 ? "is" : "are"} only counted. The newest ${finished.length} are listed.</div>` : "";
  const finProject = (g) => {
    const open = q ? true : view.isOpen(g.pid, "finished"); const id = esc(g.pid);
    let body = "";
    if (open) {
      const rows = g.bees.slice(0, limit); const rest = g.bees.length - rows.length; const step = Math.min(FINISHED_PAGE, rest);
      const window = groupBees(rows, place).get(g.pid);
      const more = rest > 0 ? `<div class="bz-more" data-bz-more><button type="button" class="bz-more-btn" data-more-finished data-bz-keep="more:${id}">Show ${step} more <span class="bz-more-n">(${rest} remaining)</span></button><button type="button" class="bz-more-all" data-all-finished>Show all</button></div>`
        : rows.length > FINISHED_PAGE ? `<div class="bz-more" data-bz-more><button type="button" class="bz-more-all" data-less-finished>Show fewer</button></div>` : "";
      body = `<div class="bz-proj-b">${deptOrder(window).map((d) => `<div class="bz-dgroup" data-bz-dept="${esc(d.did)}">${d.did ? `<div class="bz-dsub">${esc(d.dname)} <span class="bz-n">(${g.depts.get(d.did).bees.length})</span></div>` : ""}<div class="bz-grid" data-bz-shown="${d.bees.length}">${d.bees.map(finCard).join("")}</div></div>`).join("")}${more}</div>`;
    }
    return `<div class="bz-proj fin${open ? " open" : ""}" data-bz-finproj="${id}"><div class="bz-proj-h"><button type="button" class="bz-proj-t" data-finproj-toggle="${id}" data-bz-keep="fin:${id}" aria-expanded="${open}"${q ? " disabled" : ""}><span class="bz-caret" aria-hidden="true">${open ? "▾" : "▸"}</span><span class="bz-proj-name">${esc(g.pname)}</span><span class="bz-proj-n">${g.bees.length}</span></button></div>${body}</div>`;
  };
  const finHtml = !finishedOpen ? "" : !finished.length ? `<div class="bz-empty slim">Nothing finished yet.</div>`
    : `${tallyHtml}${filterHtml}${olderHtml}${matched.length ? [...groupBees(matched, place).values()].sort(byProject).map(finProject).join("") : `<div class="bz-empty slim">No finished bees match “${esc(q)}”.</div>`}`;
  const finCount = older ? `${finished.length.toLocaleString("en-US")} listed · ${total.toLocaleString("en-US")} all time` : String(total);

  return `<section class="bz-sec" data-sec="queen"><div class="bz-sec-h" data-sec-h="queen">${GROUP_LABELS.queen}</div>${queenCard}</section>`
    + `<div class="bz-scroll bz-bands" data-bz-scroll>`
    + band("queued", "waiting", queued.length + waitingN, queuedOpen, queuedHtml)
    + band("buzzing", "working", buzzing.length, activeOpen, activeHtml, activeWarn)
    + `<section class="bz-sec${finishedOpen ? "" : " closed"}" data-sec="finished"><button type="button" class="bz-sec-h bz-sec-toggle" data-sec-h="finished" data-toggle-finished data-bz-keep="finished" aria-expanded="${finishedOpen}" data-tip="${finishedOpen ? "Close" : "Open"} the list of every project"><span class="bz-caret" aria-hidden="true">${finishedOpen ? "▾" : "▸"}</span> ${GROUP_LABELS.finished} <span class="bz-n">(${finCount})</span></button>${finHtml}</section></div>`
    + groupedStripHtml({ queen, queued: queued.length + waitingN, active: buzzing.length, done: total });
}

/** The one-row summary for a very short pane. */
function groupedStripHtml({ queen, queued, active, done }) {
  const busy = queen && queen.status === "working";
  const part = (k, n, label) => `<span class="bz-st-sep" aria-hidden="true">·</span><span class="bz-st" data-st="${k}"><b>${n}</b> ${label}</span>`;
  return `<div class="bz-strip" data-bz-strip data-tip="${plural(active, "bee")} working, ${queued} waiting, ${done} finished. Make the pane taller to see them."><span class="bz-st bz-st-queen${busy ? " busy" : ""}" data-st="queen">Queen ${busy ? "Reviewing" : "Standby"}</span>`
    + `${part("queued", queued, "Queued")}${part("buzzing", active, "Active")}${part("done", done, "Done")}</div>`;
}
