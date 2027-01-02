// Small pure helpers shared by the web UI modules. A leaf module: no imports, no DOM, nothing runs on load.

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const arr = (v) => (Array.isArray(v) ? v : []);

/** v2.13.0 (MOD-06): the one list of effort levels and their names. Which ones a model has comes from the model list. */
export const EFFORT_NAMES = Object.freeze({ low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max", ultra: "Ultra" });
export const EFFORT_SHORT = Object.freeze({ ...EFFORT_NAMES, medium: "Med" });
/**
 * <option>s for the levels of one model. efforts: the model's own list, or null when the model is not in the list (then the
 * four common levels). A saved level that is not in the list stays visible, so a picker never shows another level than the one saved.
 */
export function effortOptionsHtml(efforts, current = "", { modelDefault = false } = {}) {
  const known = Array.isArray(efforts) ? efforts : ["low", "medium", "high", "xhigh"];
  const list = [...(modelDefault ? [["", "Model default"]] : []), ...known.map((e) => [e, EFFORT_NAMES[e] || e])];
  if (current && !known.includes(current)) list.push([current, `${EFFORT_NAMES[current] || current} (not on this model)`]);
  return list.map(([v, l]) => `<option value="${esc(v)}"${(current || "") === v ? " selected" : ""}>${esc(l)}</option>`).join("");
}
/** The entry of a slot { providerId, model } in the live model list, or null. */
function slotEntry(catalog, slot) {
  const pid = slot?.providerId === "fable" ? "claude" : slot?.providerId;
  return arr(catalog).flatMap((g) => arr(g?.models)).find((m) => m.providerId === pid && (m.model || "") === (slot?.model || "")) || null;
}
/** The levels of a slot { providerId, model } from the live model list, or null when it is not in there. */
export function slotEfforts(catalog, slot) {
  const hit = slotEntry(catalog, slot);
  return hit ? arr(hit.efforts) : null;
}

// ==== Codex Lightning (v1.4.0, MOD-07): the one place for who can, what it costs and how it looks ====
export const LIGHTNING_QUOTA = "Uses more Codex quota";
/** What one model-list entry says: { supported, speedup: 2 | 1.5 | null, hint }. saved = Lightning is on in the slot that is shown. */
export function speedInfoOf(entry, saved = false) {
  const supported = arr(entry?.speedTiers).includes("fast");
  const speedup = supported && [2, 1.5].includes(entry.speedup) ? entry.speedup : null;
  return { supported, speedup, hint: supported ? `${speedup ? `Up to ${speedup}x speed` : "Faster replies"} - ${LIGHTNING_QUOTA}` : saved ? "Not available right now." : "" };
}
/** The same for a slot { providerId, model, serviceTier }. Only the live list decides, never the name of a model. */
export function slotSpeedInfo(catalog, slot) {
  const saved = slot?.serviceTier === "fast";
  const info = speedInfoOf(slotEntry(catalog, slot), saved);
  // A slot on the seat's own default model names none, so the list cannot answer for it. The server checked it when it was switched on.
  return saved && !info.supported && !slot.model ? { ...info, hint: `Faster replies - ${LIGHTNING_QUOTA}` } : info;
}
/**
 * What a slot keeps of its Lightning in its next form: { serviceTier: "fast" } or {}. The same model always keeps it, also while the
 * list is missing for a moment; another model (can = the list shows it as fast) only when it can.
 */
export function keptServiceTier(prev, next, can) {
  const same = prev?.providerId === next?.providerId && (prev?.model || "") === (next?.model || "");
  return prev?.serviceTier === "fast" && (same || can === true) ? { serviceTier: "fast" } : {};
}
/** The switch under an Effort picker. "" for a model without Lightning, so nothing else on the page changes. */
export function lightningSwitchHtml(info, slot, attr, { disabled = false, label = "Lightning Mode" } = {}) {
  const on = slot?.serviceTier === "fast";
  if (!info?.supported && !on) return "";
  return `<label class="lt-row"><span>${esc(label)}<small>${esc(info.hint)}</small></span><input type="checkbox" class="sw" ${attr} aria-label="${esc(label)}"${on ? " checked" : ""}${disabled ? " disabled" : ""}></label>`;
}
/** The word on a reply or a bee card: only for the tier that was really sent. */
export const lightningTagHtml = (tier) => (tier === "fast" ? `<span class="lt-tag" data-tip="Lightning requested">Lightning</span>` : "");
