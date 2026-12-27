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
/** The levels of a slot { providerId, model } from the live model list, or null when it is not in there. */
export function slotEfforts(catalog, slot) {
  const pid = slot?.providerId === "fable" ? "claude" : slot?.providerId;
  const hit = arr(catalog).flatMap((g) => arr(g?.models)).find((m) => m.providerId === pid && (m.model || "") === (slot?.model || ""));
  return hit ? arr(hit.efforts) : null;
}
