// v2.3 (docs/DESIGN_RULES.md MNU-07): the composer's rich popovers (model / effort / steer menu, slash commands, context
// meter) open upward from the composer. They keep their full host UI, but their height is clamped to the room left
// above the composer INSIDE the Chat pane, so they can never spill out across a live Browser stage (which would freeze
// its video under a still picture).

/** Popovers clamped by watchPopoverRoom(). */
export const ROOM_POPOVERS = Object.freeze(["#composerMenu", "#slashPop", "#contextPop"]);
/** Never squeeze a popover below this (a pane that short scrolls the popover instead). */
export const MIN_ROOM_PX = 96;

/**
 * Pure: CSS px available above `anchorTop` inside a pane whose top is `paneTop` (both viewport px), divided by the
 * pane's CSS zoom, minus a small margin. Never below MIN_ROOM_PX.
 */
export function availableRoomAbove(anchorTop, paneTop, { zoom = 1, margin = 8 } = {}) {
  const z = Number(zoom) > 0 ? Number(zoom) : 1;
  const room = (Number(anchorTop) - Number(paneTop)) / z - margin;
  return Math.max(MIN_ROOM_PX, Math.floor(Number.isFinite(room) ? room : MIN_ROOM_PX));
}

/**
 * Clamp `el` (an upward popover inside .composer-wrap) to the room above its composer in its pane by setting the
 * `--pop-room` CSS variable the stylesheet folds into max-height.
 */
export function clampPopoverRoom(el, { zoomOf = () => 1 } = {}) {
  if (!el || el.hidden) return null;
  const anchor = el.closest?.(".composer-wrap") || el.parentElement;
  const pane = el.closest?.(".dock-pane") || el.closest?.("#view-chat") || anchor?.parentElement;
  if (!anchor || !pane) return null;
  const room = availableRoomAbove(anchor.getBoundingClientRect().top, pane.getBoundingClientRect().top, { zoom: zoomOf(pane) || 1 });
  el.style.setProperty("--pop-room", `${room}px`);
  return room;
}

// ==== Choice panel — the question above the chat box never takes the whole chat (v1.1.7) ====
/** The panel may take this much even where three fifths would be less, as long as the chat keeps its own part. */
export const MIN_CHOICE_PX = 150;
/** This much chat always stays in view. */
export const MIN_CHAT_PX = 96;
/** The height of the panel's first line. Only a pane too small for the chat and this line together gives the chat less. */
const HEAD_PX = 48;
/**
 * Pure: the most the panel may take of `room` (CSS px that the chat and the panel share): three fifths, or MIN_CHOICE_PX when that is more,
 * and never so much that less than MIN_CHAT_PX of chat are left. A pane that has no size yet gives MIN_CHOICE_PX.
 */
export function choiceCap(room) {
  const r = Number(room);
  if (!Number.isFinite(r) || r <= 0) return MIN_CHOICE_PX;
  return Math.floor(Math.max(HEAD_PX, Math.min(Math.max(MIN_CHOICE_PX, r * 0.6), r - MIN_CHAT_PX)));
}
/** Measure one dock and set `--choice-max` on it. offsetHeight does not change with the CSS zoom, so no factor is needed. */
export function clampChoiceDock(dockEl) {
  const pane = dockEl?.closest?.(".chatpane, #view-chat");
  if (!pane || dockEl.hidden) return null;
  let others = 0;
  for (let el = dockEl; el !== pane; el = el.parentElement)
    for (const x of el.parentElement.children)
      if (x !== el && !x.matches(".chat-scroll, .cp-list") && !["absolute", "fixed"].includes(getComputedStyle(x).position)) others += x.offsetHeight;
  const cap = `${choiceCap(pane.clientHeight - others)}px`;
  if (dockEl.style.getPropertyValue("--choice-max") !== cap) dockEl.style.setProperty("--choice-max", cap);
  return cap;
}
/** Measure again when the pane or anything beside the dock (the chat box grows with its text) changes its size. */
export function watchChoiceDock(dockEl) {
  const pane = dockEl?.closest?.(".chatpane, #view-chat");
  if (!pane || typeof ResizeObserver !== "function") return;
  const ro = new ResizeObserver(() => clampChoiceDock(dockEl));
  ro.observe(pane);
  for (const x of dockEl.parentElement.children) if (x !== dockEl) ro.observe(x);
}
/** Scroll only the list of answers, never the page: the keyboard can reach an answer that is out of sight. */
export function showOption(opt) {
  const box = opt?.closest?.(".choice-opts");
  if (!box) return;
  const top = opt.offsetTop - box.offsetTop;
  if (top < box.scrollTop) box.scrollTop = top - 3;
  else if (top + opt.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + opt.offsetHeight - box.clientHeight + 3;
}

/** Re-clamp whenever one of the popovers opens (its `hidden` flips) or the window resizes. */
export function watchPopoverRoom(doc = document, { selectors = ROOM_POPOVERS, zoomOf = () => 1 } = {}) {
  const els = selectors.map((s) => doc.querySelector(s)).filter(Boolean);
  const run = () => { for (const el of els) clampPopoverRoom(el, { zoomOf }); };
  const mo = new MutationObserver(run);
  for (const el of els) mo.observe(el, { attributes: true, attributeFilter: ["hidden", "class"] });
  doc.defaultView?.addEventListener("resize", run);
  run();
  return { run, stop() { mo.disconnect(); doc.defaultView?.removeEventListener("resize", run); } };
}
