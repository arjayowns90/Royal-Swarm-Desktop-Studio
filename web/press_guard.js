// v1.1.1 (MNU-17): a click must survive a redraw. A browser sends "click" only when the mouse goes down and up on the same element.
// The chat is redrawn by live events, and a redraw in between replaced the button, so the click was lost without a word.
// While a control inside `root` is pressed, a redraw waits: it runs right after the click, or after maxMs at the latest.

/** What counts as a control. Plain text is left out, so marking text never holds the chat back. */
export const PRESSABLE = "button, input, label, summary, select, a, [role=button], [role=link]";

export function createPressGuard(root, { maxMs = 1200, win = globalThis } = {}) {
  let held = false; let timer = 0; let waiting = null;
  const release = () => {
    clearTimeout(timer);
    held = false;
    const fn = waiting; waiting = null;
    fn?.();
  };
  root.addEventListener("pointerdown", (e) => {
    if (e.button || !e.target.closest?.(PRESSABLE)) return;
    held = true;
    clearTimeout(timer);
    timer = setTimeout(release, maxMs);
  }, true);
  // "click" follows "pointerup" in the same task, so the next task is the first moment after it
  const up = () => { if (held) { clearTimeout(timer); timer = setTimeout(release, 0); } };
  for (const k of ["pointerup", "pointercancel"]) win.addEventListener(k, up, true);
  // Never with capture: that also hears the chat box lose the focus, which happens between mouse down and up of every press after typing
  win.addEventListener("blur", up);
  return {
    /** true = a control is pressed right now: `redraw` runs after the click instead (the last one given wins). */
    defer(redraw) { if (held) waiting = redraw; return held; },
  };
}
