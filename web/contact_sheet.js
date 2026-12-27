// v2.15.0: the contact sheet of a live test: one numbered grid cut out of ONE picture, a counter of what is really loaded, and
// full-size pictures only on a click. "Load originals" loads all of them.
import { esc } from "./api.js";
import { arr } from "./shared_utils.js";

export const SHEET_MAX_DETAILS = 3; // what Queen Bee may open; the same number as in server/contact_sheet.mjs

/**
 * live: { round, shots: [{ n, label }], grid: { cols, rows }, sheet, opened } of one live test.
 * view: { open: [numbers], all, loaded: Set, failed: Set }, urlOf(which) -> address of "sheet" or of picture n.
 */
export function contactSheetHtml(live, { view = {}, urlOf = () => "", key = "" } = {}) {
  const shots = arr(live?.shots); if (!shots.length) return "";
  const { cols = 1, rows = 1 } = live.grid || {};
  const failed = (n) => Boolean(view.failed?.has(n));
  const isOpen = (n) => !failed(n) && (view.all === true || arr(view.open).includes(n));
  const loaded = shots.filter((s) => isOpen(s.n) && view.loaded?.has(s.n)).length; // only what really arrived counts
  const share = (at, of) => (of > 1 ? `${(at / (of - 1)) * 100}%` : "0");
  const cell = (s) => {
    const i = s.n - 1;
    const pic = isOpen(s.n) ? `<img src="${esc(urlOf(s.n))}" alt="${esc(s.label)}" data-sheet-img="${s.n}" data-sheet="${esc(key)}">`
      : live.sheet ? `<span class="cs-thumb" style="background-image:url('${esc(urlOf("sheet"))}');background-size:${cols * 100}% ${rows * 100}%;background-position:${share(i % cols, cols)} ${share(Math.floor(i / cols), rows)}"></span>` : `<span class="cs-thumb"></span>`;
    return `<li><button type="button" class="cs-cell${isOpen(s.n) ? " on" : ""}" data-sheet-open="${s.n}" data-sheet="${esc(key)}" data-keep="cs-${esc(key)}-${s.n}" aria-pressed="${isOpen(s.n)}" aria-label="Picture ${s.n}: ${esc(s.label)}">${pic}<b>${s.n}</b></button><small>${esc(s.label)}${failed(s.n) ? ` <span class="hs-bad" data-sheet-failed="${s.n}">Not loaded. Click the picture to try again.</span>` : ""}</small></li>`;
  };
  return `<section class="cs" data-contact-sheet="${esc(key)}" data-sheet-total="${shots.length}"><header><b>Pictures</b><span class="hs-chip" data-sheet-count aria-live="polite">${loaded} of ${shots.length} originals loaded</span>${arr(live.opened).length ? `<span class="hs-chip" data-sheet-queen>Queen Bee opened ${arr(live.opened).length} of ${SHEET_MAX_DETAILS}: ${live.opened.map(Number).join(", ")}</span>` : ""}<button type="button" class="btn sm" data-sheet-all="${esc(key)}" data-keep="cs-all-${esc(key)}"${loaded === shots.length ? " disabled" : ""}>Load originals</button></header><ol class="cs-grid">${shots.map(cell).join("")}</ol></section>`;
}

/** Which originals are open, per sheet. onClick() returns true when the click was for a sheet. */
export function createContactSheets({ rerender = () => {}, doc = globalThis.document } = {}) {
  const views = new Map();
  const of = (key) => { if (!views.has(key)) views.set(key, { open: [], all: false, loaded: new Set(), failed: new Set() }); return views.get(key); };
  /** A picture arrived, or did not. The counter changes in place: a redraw would load the picture again. */
  function settled(img, ok) {
    const key = img?.dataset?.sheet; const n = Number(img?.dataset?.sheetImg); if (!key || !n || !views.has(key)) return;
    const v = views.get(key);
    if (!ok) { v.loaded.delete(n); v.failed.add(n); v.open = v.open.filter((x) => x !== n); rerender(); return; }
    if (v.loaded.has(n)) return;
    v.loaded.add(n);
    for (const box of doc?.querySelectorAll?.("[data-contact-sheet]") || []) {
      if (box.dataset.contactSheet !== key) continue;
      const total = Number(box.dataset.sheetTotal) || 0; const chip = box.querySelector("[data-sheet-count]"); const all = box.querySelector("[data-sheet-all]");
      if (chip) chip.textContent = `${v.loaded.size} of ${total} originals loaded`;
      if (all) all.disabled = v.loaded.size >= total;
    }
  }
  const hear = (ok) => (e) => { if (e.target?.dataset?.sheetImg) settled(e.target, ok); };
  doc?.addEventListener?.("load", hear(true), true); doc?.addEventListener?.("error", hear(false), true); // these two do not bubble
  return {
    view: of, settled,
    onClick(e) {
      const all = e.target.closest("[data-sheet-all]");
      if (all) { const v = of(all.dataset.sheetAll); v.all = true; v.failed.clear(); rerender(); return true; }
      const one = e.target.closest("[data-sheet-open]"); if (!one) return false;
      const v = of(one.dataset.sheet); const n = Number(one.dataset.sheetOpen);
      if (v.failed.delete(n)) { if (!v.all && !v.open.includes(n)) v.open = [...v.open, n]; } // another try
      else if (!v.all) { v.loaded.delete(n); v.open = v.open.includes(n) ? v.open.filter((x) => x !== n) : [...v.open, n]; }
      rerender();
      return true;
    },
  };
}
