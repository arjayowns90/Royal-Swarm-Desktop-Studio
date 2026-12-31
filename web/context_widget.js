// v1.2.2 Context Window Meter: a compact "18%" pill inside the chat composer controls and an Antigravity-dark
// Context popover (used / limit, color-coded multi-segment bar, the model's own context limit as plain numbers, project memory,
// per-bucket breakdown legend and a 1-click Compact now). Pure helpers (no DOM) are unit-tested in Node.

import { esc } from "./shared_utils.js";

export const CONTEXT_SEGMENTS = Object.freeze([
  ["messages", "Messages", "#3b82f6"],
  ["systemTools", "System tools", "#f97316"],
  ["mcpTools", "MCP tools", "#10b981"],
  ["systemPrompt", "System prompt", "#f59e0b"],
  ["skills", "Skills", "#9ca3af"],
]);
export const WARN_PCT = 75;
export const DANGER_PCT = 90;
/** v1.1.1 (CTX-07): from this size on the popover says how much the CLI session holds besides the chat. */
const SESSION_OVERHEAD_MIN_TOKENS = 4_000;

// ---- v2.12.0 (CTX-05) Fresh Start: the quiet nudge above the chat box and the preview dialog
/** The nudge shows at this measured size, or at this share of the model's real window, whichever is lower. */
export const FRESH_NUDGE_TOKENS = 200_000;
export const FRESH_NUDGE_SHARE = 0.6;
/** A dismissed nudge returns only after the chat grew by this much more. */
export const FRESH_NUDGE_STEP_TOKENS = 100_000;
const FRESH_KEEP = 2; // FRESH_KEEP_MESSAGES of server/fresh_start.mjs: shorter chats have nothing to condense
const NUDGE_KEY = "hmd_fresh_nudge";

/** 1M, 500K, 42.5K, 900 (mirror of server/context_meter.mjs fmtTokens). */
export function fmtTokens(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1_000_000) return `${+(v / 1_000_000).toFixed(v % 1_000_000 ? 1 : 0)}M`;
  if (v >= 1_000) return `${+(v / 1_000).toFixed(v >= 100_000 || v % 1_000 === 0 ? 0 : 1)}K`;
  return String(Math.round(v));
}

/** "ok" | "warn" (>= 75 %) | "danger" (>= 90 %). */
export function contextLevel(pct) { const p = Number(pct) || 0; return p >= DANGER_PCT ? "danger" : p >= WARN_PCT ? "warn" : "ok"; }

/** v1.2.19: CLI origin -> the name shown on a synced (untouched imported) chat. */
export const ARCHIVE_SOURCES = Object.freeze({ claude: "Claude Code", codex: "GPT / Codex", antigravity: "Antigravity" });
export const archiveSourceName = (origin) => ARCHIVE_SOURCES[origin] || (origin ? String(origin).charAt(0).toUpperCase() + String(origin).slice(1) : "a CLI");
/** v1.2.19: tooltip of the calm "Synced" pill. */
export const syncedTip = (ctx) => `Synced archive from ${archiveSourceName(ctx?.importedFrom)} — context starts fresh if you reply or copy into a project`;

/** Pill state: { text: "18%", level, ring (0..1) } - always 0..100 %; an untouched imported archive reads "Synced". */
export function contextPill(ctx) {
  if (ctx?.importedArchive) return { text: "Synced", level: "synced", ring: 0, archive: true };
  const pct = Math.min(100, Math.max(0, Number(ctx?.pct) || 0));
  // v2.4.2 (H3): older history dropped by the CLI's byte cap is never shown behind a green meter
  const byteCap = Number(ctx?.byteTrimmed) > 0;
  const level = contextLevel(pct);
  return { text: `${Math.round(pct)}%`, level: byteCap && level === "ok" ? "warn" : level, ring: Math.min(1, pct / 100), ...(byteCap ? { byteCap: true } : {}) };
}

/** Bar segments in CONTEXT_SEGMENTS order: [{ key, label, color, tokens, width (% of the limit, total capped at 100) }]. */
export function contextSegments(ctx) {
  const limit = Math.max(1, Number(ctx?.limitTokens) || 1);
  let left = 100;
  return CONTEXT_SEGMENTS.map(([key, label, color]) => {
    const tokens = Math.max(0, Number(ctx?.breakdown?.[key]) || 0);
    const width = Math.min(left, Math.round((tokens / limit) * 10000) / 100);
    left = Math.max(0, left - width);
    return { key, label, color, tokens, width };
  });
}

/** The sizes this model can be given. The one in use is always among them, even when it came from the old setting. */
function sizeOptions(ctx) {
  const presets = Array.isArray(ctx?.presets) ? ctx.presets : []; const cur = Number(ctx?.configuredTokens) || 0;
  if (!presets.length || !cur || presets.some((p) => p.value === cur)) return presets;
  return [...presets, { value: cur, label: fmtTokens(cur) }].sort((a, b) => a.value - b.value);
}
/** v1.2.0 (CTX-11): the context limit of this chat's model. An option is a number and nothing else; a model of fixed size shows its number. */
export function presetSelectHtml(ctx) {
  const options = sizeOptions(ctx);
  if (!options.length) return `<div class="ctx-row"><span>Context limit (model)</span><b data-ctx-fixed>${esc(fmtTokens(ctx?.configuredTokens || ctx?.limitTokens))}</b></div>`;
  return `<label class="ctx-row"><span>Context limit (model)</span><select data-ctx-select aria-label="Context limit of this model">${options.map((p) => `<option value="${esc(p.value)}"${p.value === ctx.configuredTokens ? " selected" : ""}>${esc(p.label)}</option>`).join("")}</select></label>`;
}
/** What the number means: when the chat is compacted, Queen Bee's own cap, the usable part, and a saved number this model cannot hold. */
export function sizeNoteHtml(ctx) {
  const at = Number(ctx?.compactAtTokens) || 0; const cap = Number(ctx?.queenCeilingTokens) || 0; const usable = Number(ctx?.limitTokens) || 0;
  const lines = [
    at ? `Compacts at ${fmtTokens(at)}${cap && !ctx.direct ? ` · Queen ${ctx.pickedTokens ? "" : "default "}cap ${fmtTokens(cap)}` : ""}` : "",
    ctx?.configuredTokens && usable && usable !== ctx.configuredTokens ? `Usable: ${usable.toLocaleString("en-US")} tokens` : "",
    ctx?.pickClamped ? `You saved ${fmtTokens(ctx.pickedTokens)}. This model uses ${fmtTokens(ctx.configuredTokens)}.` : "",
  ].filter(Boolean);
  return `${lines.map((t) => `<div class="ctx-note">${esc(t)}</div>`).join("")}${ctx?.pickedTokens ? `<button type="button" class="ctx-default" data-ctx-act="default">Use the model's default</button>` : ""}`;
}
/** "Messages includes 2.4 KB Project Memory (12 facts)" */
export const memoryNoteHtml = (ctx) => (Number(ctx?.memoryBytes) > 0 ? `<div class="ctx-note" data-ctx-memory>Messages includes ${esc((ctx.memoryBytes / 1024).toFixed(1))} KB Project Memory (${esc(ctx.memoryFacts)} fact${ctx.memoryFacts === 1 ? "" : "s"})</div>` : "");

export function contextPopoverHtml(ctx, { busy = false } = {}) {
  if (!ctx) return `<div class="ctx-h">Context Window</div><div class="ctx-empty">Start a chat to measure its context window.</div>`;
  if (ctx.importedArchive) {
    return `<div class="ctx-h">Context Window</div>
    <div class="ctx-top"><span class="ctx-used synced">Synced archive</span><span class="ctx-num">${esc(archiveSourceName(ctx.importedFrom))}</span></div>
    <p class="ctx-archive" data-ctx-archive>This chat was synced from ${esc(archiveSourceName(ctx.importedFrom))} and has not been continued in Royal-Swarm yet, so none of it is in a context window. Context starts fresh if you reply or copy it into a project.</p>
    ${presetSelectHtml(ctx)}`;
  }
  const pct = Math.min(100, Math.max(0, Number(ctx.pct) || 0));
  const level = contextLevel(pct);
  const segs = contextSegments(ctx);
  return `<div class="ctx-h">Context Window${ctx.windowMeasured ? `<span class="ctx-badge">Measured</span>` : ""}</div>
    <div class="ctx-top"><span class="ctx-used ${level}">${esc(pct >= 10 ? Math.round(pct) : pct.toFixed(1))}% used</span><span class="ctx-num">${esc(fmtTokens(ctx.usedTokens))} / ${ctx.windowMeasured ? "" : "≈"}${esc(fmtTokens(ctx.limitTokens))}</span></div>
    <div class="ctx-bar" role="img" aria-label="${esc(`${Math.round(pct)}% of the context window used`)}">${segs.filter((s) => s.width > 0).map((s) => `<i style="width:${s.width}%;background:${s.color}" title="${esc(`${s.label}: ${fmtTokens(s.tokens)}`)}"></i>`).join("")}</div>
    ${memoryNoteHtml(ctx)}
    ${presetSelectHtml(ctx)}
    ${sizeNoteHtml(ctx)}
    ${ctx.needsCompact ? `<div class="ctx-hint">Would compact now</div>` : ""}
    ${historyNoteHtml(ctx)}
    ${realUsageHtml(ctx)}
    <ul class="ctx-legend">${segs.map((s) => `<li><i style="background:${s.color}"></i><span>${esc(s.label)}</span><b>${esc(fmtTokens(s.tokens))}</b></li>`).join("")}</ul>
    ${ctx.memoryProjectId ? `<button type="button" class="ctx-compact ctx-memory" data-ctx-act="memory">Project memory (${esc(ctx.memoryFacts || 0)})</button>` : ""}
    <button type="button" class="ctx-compact" data-ctx-act="compact"${busy || !ctx.compactable ? " disabled" : ""} data-tip="Save lasting facts, then condense older turns into one summary (the latest 4 messages stay word for word)">${busy ? "Compacting…" : "Compact now"}</button>
    <button type="button" class="ctx-compact ctx-fresh" data-fresh="open"${busy || !canFreshStart(ctx) ? " disabled" : ""} data-tip="Go on in this chat from a short note that you check first">Fresh Start</button>`;
}

/** v2.4.2 (H3): "N older messages exceed this CLI's single-turn byte cap — compact to fold them cleanly". */
export function byteCapNote(ctx) {
  const n = Number(ctx?.byteTrimmed) || 0;
  if (n <= 0) return "";
  return `${n} older message${n === 1 ? "" : "s"} exceed${n === 1 ? "s" : ""} this CLI's single-turn byte cap${ctx.byteCapLabel ? ` (${ctx.byteCapLabel})` : ""} — compact to fold them cleanly`;
}

/** v1.3.31: how much of the thread a fresh turn really sends (server packHistory); flags budget trims / clipped pastes. */
export function historyNoteHtml(ctx) {
  const sent = Number(ctx?.sentMessages);
  if (!Number.isFinite(sent)) return "";
  const trimmed = Number(ctx.trimmedMessages) || 0; const clipped = Number(ctx.clippedMessages) || 0;
  const text = trimmed
    ? `Sending the newest ${sent} messages · ${trimmed} older left out to fit the budget`
    : `Sending all ${sent} message${sent === 1 ? "" : "s"}${clipped ? ` · ${clipped} huge paste${clipped === 1 ? "" : "s"} clipped` : ""}`;
  const cap = byteCapNote(ctx);
  return `<div class="ctx-hint" data-ctx-history>${esc(text)}</div>${cap ? `<div class="ctx-hint" data-ctx-bytecap role="status">⚠ ${esc(cap)}</div>` : ""}`;
}

/** v1.2.5: real CLI token usage line (only when the thread's replies carried usage from Claude Code / Codex). */
export function realUsageHtml(ctx) {
  const r = ctx?.real; if (!r || !r.turns) return "";
  const c = Number(r.costUsd);
  const cost = r.costUsd != null && Number.isFinite(c) ? ` · $${c < 1 ? c.toFixed(3) : c.toFixed(2)} total` : "";
  const held = Number(ctx.sessionOverheadTokens) >= SESSION_OVERHEAD_MIN_TOKENS ? ` · about ${fmtTokens(ctx.sessionOverheadTokens)} held by the CLI session (files read, pictures, tool results)` : "";
  return `<div class="ctx-real" data-tip="${esc(`Measured from the CLI's own usage reports (${r.turns} turn${r.turns === 1 ? "" : "s"}); estimate ${fmtTokens(ctx.estimatedTokens || 0)}`)}">Real usage · last turn ${esc(fmtTokens(r.lastTurnTokens))} · ${esc(fmtTokens(r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens))} in / ${esc(fmtTokens(r.outputTokens))} out${esc(cost)}${esc(held)}</div>`;
}

/** Is there something to condense? An untouched synced chat and a chat of a few messages have nothing. A summary is no message (same count as the server). */
export const canFreshStart = (ctx) => Boolean(ctx) && !ctx.importedArchive && Number(ctx.realMessageCount ?? ctx.messageCount) > FRESH_KEEP;

/** Size at which the nudge appears, or null when the size or the window is unknown (then it never shows). */
export function freshNudgeAt(ctx) {
  const used = Number(ctx?.usedTokens); const real = Math.min(Number(ctx?.autoResolvedTokens) || Infinity, Number(ctx?.limitTokens) || Infinity);
  if (!canFreshStart(ctx) || !(used > 0) || !Number.isFinite(real)) return null;
  return Math.min(FRESH_NUDGE_TOKENS, Math.round(real * FRESH_NUDGE_SHARE));
}

/** dismissedAt: the size at which the user closed the nudge in this chat (0 = never). Only while the chat is idle. */
export function shouldNudge(ctx, { idle = false, dismissedAt = 0 } = {}) {
  const at = freshNudgeAt(ctx);
  if (!idle || at === null || ctx.usedTokens < at) return false;
  return !(dismissedAt > 0) || ctx.usedTokens >= dismissedAt + FRESH_NUDGE_STEP_TOKENS;
}

export const freshNudgeHtml = (ctx) => `<span class="fresh-nudge-text">This chat is getting long (${esc(fmtTokens(ctx.usedTokens))}). A Fresh Start goes on from a short note.</span><button type="button" class="fresh-nudge-go" data-fresh="open">Fresh Start</button><button type="button" class="fresh-nudge-x" data-fresh="dismiss" aria-label="Hide this hint">×</button>`;

const SHELL_HEAD = `<h3>Fresh Start</h3>`;
export const freshWaitHtml = () => `${SHELL_HEAD}<p class="modal-text">An AI model reads this chat and writes a short note. This can take a few minutes. Nothing changes until you click Apply.</p>
  <div class="fresh-wait" role="status">Writing the note…</div>
  <div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button></div>`;

/** What the user should know about the draft: what was read, what was left out. Only what is true for this one. */
export function freshRemarks(d) {
  return [
    d.partsRead < d.parts ? `The writer confirmed only ${d.partsRead} of ${d.parts} parts of the chat. Check the note closely.` : "",
    d.leftOut ? `${d.leftOut} finished point${d.leftOut === 1 ? " was" : "s were"} left out to fit.` : "",
    d.quotesDropped ? `${d.quotesDropped} line${d.quotesDropped === 1 ? " was" : "s were"} removed, because the server could not confirm ${d.quotesDropped === 1 ? "it" : "them"} as your exact words or as a checked fact.` : "",
  ].filter(Boolean);
}
export const freshPreviewHtml = (d) => `${SHELL_HEAD}<p class="modal-text">Check the note and change what you like. Apply archives the older messages and goes on in this same chat with the note and your latest ${esc(d.keep)} messages.</p>
  ${freshRemarks(d).map((t) => `<p class="modal-text fresh-remark">${esc(t)}</p>`).join("")}
  <textarea class="fresh-note" name="note" spellcheck="false" aria-label="Fresh Start note">${esc(d.note)}</textarea>
  <div class="fresh-size" data-size></div>
  <div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button type="button" class="btn primary" data-apply>Apply</button></div>`;
const noteBytes = (s) => new TextEncoder().encode(s.trim()).length;

/** What happened to the project memory on the way: "" when there was nothing to read. */
export function compactMemoryText(n) {
  if (!n) return "";
  if (n.status === "skipped") return `. Project memory was not updated: ${n.reason}`;
  return n.saved ? `. ${n.saved} change${n.saved === 1 ? "" : "s"} saved in Project memory` : "";
}

/** Tiny ring meter for the pill (stroke-dasharray over a 2πr ≈ 37.7 circumference). */
export function ringSvg(ring) {
  const c = 37.7; const on = Math.max(0, Math.min(1, Number(ring) || 0)) * c;
  return `<svg class="ctx-ring" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" class="ctx-ring-bg"/><circle cx="8" cy="8" r="6" class="ctx-ring-fg" stroke-dasharray="${on.toFixed(2)} ${c}" transform="rotate(-90 8 8)"/></svg>`;
}

/**
 * DOM wiring: pill = #btnContext, popover = #contextPop, nudge = #freshNudge. deps: { api, getThreadId(), toast(text, opts),
 * modal(html, { onDismiss }), isIdle(threadId), storage }. Returns { refresh(), refreshSoon(), paintNudge(), close(), get snapshot() }.
 */
export function createContextWidget({ pill, pop, nudge = null, api, getThreadId, toast = () => {}, modal = null, openMemory = null, isIdle = () => false, storage = null }) {
  let ctx = null; let ctxId = null; let nudgeHtml = ""; let open = false; let seq = 0; let timer = 0;
  const compacting = new Set(); // v1.2.1: the chats that are being compacted. The others stay usable
  const paint = () => {
    const st = contextPill(ctx);
    pill.dataset.level = ctx ? st.level : "ok";
    pill.classList.toggle("synced", Boolean(st.archive));
    // v1.2.19: an untouched imported archive gets a calm muted "Synced" pill (no ring, no percentage)
    pill.innerHTML = st.archive ? `<b class="ctx-pill-pct ctx-pill-synced">Synced</b>` : `${ringSvg(ctx ? st.ring : 0)}<b class="ctx-pill-pct">${ctx ? st.text : "0%"}</b>`;
    pill.dataset.tip = st.archive ? syncedTip(ctx) : st.byteCap ? byteCapNote(ctx) : "Context window usage & auto-compact";
    pill.setAttribute("aria-label", st.archive ? `${syncedTip(ctx)} — auto-compact settings` : `Context window usage ${ctx ? st.text : "0%"} — auto-compact settings`);
    if (open) pop.innerHTML = contextPopoverHtml(ctx, { busy: compacting.has(getThreadId()) });
    paintNudge();
  };
  // ---- Fresh Start (v2.12.0, CTX-05)
  const dismissals = () => { try { return JSON.parse(storage?.getItem(NUDGE_KEY) || "{}") || {}; } catch { return {}; } };
  const setDismissed = (id, tokens) => {
    const rest = Object.entries(dismissals()).filter(([k]) => k !== id).slice(-49); // the newest 50 chats are enough
    try { storage?.setItem(NUDGE_KEY, JSON.stringify(Object.fromEntries(tokens ? [...rest, [id, tokens]] : rest))); } catch { /* storage blocked */ }
  };
  function paintNudge() {
    if (!nudge) return;
    const id = getThreadId();
    const show = Boolean(id) && id === ctxId && shouldNudge(ctx, { idle: isIdle(id), dismissedAt: Number(dismissals()[id]) || 0 });
    const html = show ? freshNudgeHtml(ctx) : "";
    if (html !== nudgeHtml) nudge.innerHTML = nudgeHtml = html;
    nudge.hidden = !show;
  }
  async function openFreshStart() {
    const id = getThreadId(); if (!id || !modal) return;
    close();
    const url = `/api/threads/${encodeURIComponent(id)}/fresh-start`;
    const stop = new AbortController(); let gone = false;
    const dlg = modal(`<div class="modal small fresh-modal" aria-label="Fresh Start">${freshWaitHtml()}</div>`, { onDismiss: () => { gone = true; stop.abort(); } });
    const box = dlg.back.querySelector(".fresh-modal"); const $ = (sel) => box.querySelector(sel);
    const cancel = () => { $("[data-x]").onclick = dlg.dismiss; };
    cancel(); $("[data-x]").focus();
    let draft;
    try { draft = await api(`${url}/draft`, {}, { signal: stop.signal }); } catch (err) {
      if (gone) return;
      $(".fresh-wait").hidden = true; $("[data-msg]").textContent = err.message; $("[data-x]").textContent = "Close";
      return;
    }
    if (gone) return;
    box.innerHTML = freshPreviewHtml(draft); cancel();
    const note = $(".fresh-note"); const go = $("[data-apply]"); let sending = false;
    const size = () => { const n = noteBytes(note.value); const over = n > draft.maxBytes; $("[data-size]").textContent = `${n} of ${draft.maxBytes} bytes`; $("[data-size]").classList.toggle("over", over); go.disabled = sending || over || !n; };
    note.oninput = size; size(); note.focus({ preventScroll: true }); note.setSelectionRange(0, 0);
    go.onclick = async () => {
      if (sending) return;
      sending = true; size(); $("[data-msg]").textContent = "";
      try {
        const r = await api(`${url}/apply`, { note: note.value, revision: draft.revision });
        setDismissed(id, 0);
        dlg.close();
        toast(`Fresh Start is on. ${r.archived} older message${r.archived === 1 ? " is" : "s are"} archived.`, { ms: 3000 });
        refresh();
      } catch (err) { if (!gone) $("[data-msg]").textContent = err.message; sending = false; if (!gone) size(); }
    };
  }
  nudge?.addEventListener("click", (e) => {
    const act = e.target.closest("[data-fresh]")?.dataset.fresh;
    if (act === "open") openFreshStart();
    if (act === "dismiss" && ctx && ctxId) { setDismissed(ctxId, ctx.usedTokens); paintNudge(); }
  });
  async function refresh() {
    const id = getThreadId();
    const mine = ++seq;
    if (!id) { ctx = null; ctxId = null; paint(); return; }
    if (id !== ctxId) { ctxId = null; paintNudge(); } // the old chat's size says nothing about this one
    try { const r = await api(`/api/threads/${encodeURIComponent(id)}/context`); if (mine === seq) ctx = r; } catch { if (mine === seq) ctx = null; }
    if (mine === seq) { ctxId = id; paint(); }
  }
  /** Do the numbers on screen belong to the open chat? Right after a switch they are still the old chat's. */
  const measured = () => Boolean(ctxId) && ctxId === getThreadId();
  const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refresh, 250); };
  const close = () => { open = false; pop.hidden = true; pill.setAttribute("aria-expanded", "false"); };
  const show = () => { open = true; pop.hidden = false; pill.setAttribute("aria-expanded", "true"); paint(); refresh(); };
  pill.addEventListener("click", () => (open ? close() : show()));
  pop.addEventListener("change", async (e) => {
    const sel = e.target.closest("[data-ctx-select]"); if (!sel) return;
    await saveSize(Number(sel.value), `Context limit: ${sel.selectedOptions[0]?.textContent || sel.value}`);
  });
  /** One number per model, for every chat with it. null = back to the model's default. */
  async function saveSize(value, done) {
    if (!measured()) { paint(); return; } // the list goes back to what is true
    if (!ctx?.modelKey) return;
    try { await api("/api/context/settings", { byModel: { [ctx.modelKey]: value } }); toast(done, { ms: 1600 }); } catch (err) { toast(err.message, { error: true }); }
    refresh();
  }
  pop.addEventListener("click", async (e) => {
    if (e.target.closest("[data-fresh=open]")) { openFreshStart(); return; }
    if (e.target.closest("[data-ctx-act=default]")) { await saveSize(null, "Context limit: the model's default"); return; }
    if (e.target.closest("[data-ctx-act=memory]")) { if (!measured()) return; const id = ctx?.memoryProjectId; close(); openMemory?.(id); return; }
    if (!e.target.closest("[data-ctx-act=compact]")) return;
    const id = getThreadId(); if (!id || compacting.has(id)) return;
    const asked = seq; compacting.add(id); paint();
    try {
      const r = await api(`/api/threads/${encodeURIComponent(id)}/compact`, {});
      // this can take a minute: the answer counts only for its own chat, and only when nothing newer was read meanwhile
      if (getThreadId() === id && asked === seq) { seq++; ctx = r; ctxId = id; } else refresh();
      toast(r.compacted ? `Compacted ${r.compactedCount} earlier messages${compactMemoryText(r.notepad)}` : r.sessionReset ? "Started a new Queen session" : "Nothing to compact yet", { ms: 2000 });
    } catch (err) { toast(err.message, { error: true }); } finally { compacting.delete(id); paint(); }
  });
  document.addEventListener("pointerdown", (e) => { if (open && !pop.contains(e.target) && !pill.contains(e.target)) close(); });
  document.addEventListener("keydown", (e) => { if (open && e.key === "Escape") { close(); pill.focus(); } });
  paint();
  return { refresh, refreshSoon, paintNudge, close, get snapshot() { return ctx; } };
}
