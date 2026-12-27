// v2.12.2 (GPU-13): the one answer to "is this window in front?" for every decoration that keeps drawing
// (3D head, background slideshow, falling snow).
//
// While another program is in front (Alt-Tab), Windows switches between two GPU drawn windows. A decoration that keeps sending new
// frames during that switch can leave a stripe of old picture on screen, so all of them stop here and leave their last picture up.
//
// Does NOT own: what each decoration does when it stops or starts again (honeycomb_head.js, bg_slideshow.js, seasons.js).

/** Focus inside an embedded frame sends no more blur / focus to this window, so it is looked up this often until focus comes back here. */
export const FRAME_FOCUS_POLL_MS = 400;

/**
 * watchAway({ win, doc, onChange }) -> { away, hidden, blurred, stop() }
 * - hidden: minimised, covered or on another desktop. blurred: another window has the keyboard. away: either of the two.
 * - A click into an embedded frame of this same window also sends "blur". That is not away.
 * - The window counts as in front until the first "blur", so a start in the background still shows its first pictures.
 * - onChange runs right inside the browser event, and only when hidden or blurred really changed. Alt-Tab and then minimise are two
 *   changes of ONE absence: who measures how long the window was away counts from the first (seasons.js).
 */
export function watchAway({ win = globalThis.window, doc = globalThis.document, onChange = () => {} } = {}) {
  const st = { hidden: Boolean(doc?.hidden), blurred: false };
  let poll = 0;
  const update = (blurred) => {
    const hidden = Boolean(doc?.hidden);
    if (hidden === st.hidden && blurred === st.blurred) return;
    st.hidden = hidden; st.blurred = blurred;
    onChange(st);
  };
  const inFrame = () => /^(iframe|embed|object)$/i.test(doc?.activeElement?.tagName || "");
  const hasFocus = () => { try { return doc.hasFocus() === true; } catch { return false; } };
  const endPoll = () => { if (poll) { clearInterval(poll); poll = 0; } };
  const onBlur = () => {
    if (!inFrame()) { update(true); return; }
    update(!hasFocus());
    if (poll) return;
    poll = setInterval(() => update(!hasFocus()), FRAME_FOCUS_POLL_MS);
    poll.unref?.();
  };
  const onFocus = () => { endPoll(); update(false); };
  const onVisibility = () => update(st.blurred);
  win?.addEventListener?.("blur", onBlur);
  win?.addEventListener?.("focus", onFocus);
  doc?.addEventListener?.("visibilitychange", onVisibility);
  return {
    get hidden() { return st.hidden; },
    get blurred() { return st.blurred; },
    get away() { return st.hidden || st.blurred; },
    stop() {
      endPoll();
      win?.removeEventListener?.("blur", onBlur);
      win?.removeEventListener?.("focus", onFocus);
      doc?.removeEventListener?.("visibilitychange", onVisibility);
    },
  };
}
