// v2.13.0 Councils: the start card (who sits, who sits out, the real number of turns), the quota warning of Queen's Royal
// Council and the one launcher behind the Studio tab, the finished-job card and the chat. Nothing here starts by itself: every
// start is the user's click, and Queen's Royal Council also needs the one-time token of its own warning (HST-20).
// The *Html functions are pure strings (unit-tested in Node); createCouncilLauncher() owns the small state and the clicks.
import { esc } from "./api.js";
import { arr, EFFORT_NAMES } from "./shared_utils.js";

export const COUNCIL_NAMES = Object.freeze({ fac: "Fast Action Council", hc: "High Council", qrc: "Queen's Royal Council" });
const SHORT_START = Object.freeze({ fac: "Fast Action", hc: "High Council", qrc: "Queen's Royal Council" });
const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
const icon = (id) => `<svg class="cn-ico" aria-hidden="true"><use href="#i-${id}"/></svg>`;

/** "High effort", or "Max and Extra effort" when the seats differ. */
export function effortText(seats) {
  const names = [...new Set(arr(seats).map((s) => EFFORT_NAMES[s.effort]).filter(Boolean))];
  return names.length ? `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]} effort` : "Model default effort";
}
export const turnsText = (card) => `${plural(Number(card?.turns) || 0, "model turn")}${card?.queenSummary ? " + Queen's summary" : ""}`;
const outText = (out) => arr(out).map((o) => `${o.label} ${o.builder ? "sits out: it built this code" : `cannot sit: ${o.reason}`}`).join(". ");

/** v1.4.0 (MOD-07, HST-20): a seat with Lightning says so wherever the seats are listed, and the extra quota is named before a start. */
const seatWithSpeed = (s) => `${s.label}${s?.serviceTier === "fast" ? " (Lightning)" : ""}`;
export function lightningNote(seats) {
  const names = [...new Set(arr(seats).filter((s) => s?.serviceTier === "fast").map((s) => s.label))].join(", ");
  return names ? `Lightning Mode is on for ${names} — uses more Codex quota.` : "";
}
const lightningHtml = (seats) => { const fastNote = lightningNote(seats); return fastNote ? `<p class="cn-out" data-council-lightning>${esc(fastNote)}</p>` : ""; };

function councilBlock(card, { main = false, busy = false, locked = false } = {}) {
  const facts = main
    ? `<div class="hs-chips"><span class="hs-chip">${esc(effortText(card.seats))}</span><span class="hs-chip">${plural(card.rounds, "round")}</span><span class="hs-chip" data-council-turns="${card.turns}">${esc(turnsText(card))}</span></div>`
    : `<small>${esc(effortText(card.seats))} · ${plural(card.rounds, "round")} · <span data-council-turns="${card.turns}">${esc(turnsText(card))}</span></small>`;
  const seats = `<p class="cn-seats"><span class="muted">Seats:</span> ${esc(arr(card.seats).map(seatWithSpeed).join(" · ") || "none")}</p>`;
  const out = arr(card.out).length ? `<p class="cn-out" data-council-out>${esc(outText(card.out))}.</p>` : "";
  const problem = card.problem ? `<p class="hs-bad" data-council-problem>${esc(card.problem)}</p>` : "";
  const note = main && card.note ? `<p class="cn-out" data-council-note>${esc(card.note)}</p>` : "";
  const ultra = card.ultraNote ? `<p class="cn-out">${esc(card.ultraNote)}</p>` : "";
  return `<div class="cn-block${main ? " main" : ""}" data-council-card="${esc(card.kind)}"><div class="cn-block-t"><b>${esc(card.name)}</b>${facts}${main ? seats : ""}${out}${note}${ultra}${lightningHtml(card.seats)}${problem}</div>`
    + `<button type="button" class="btn sm${main ? " primary" : ""}" data-council-start="${esc(card.kind)}" data-keep="cn-start-${esc(card.kind)}"${busy || locked || !card.canStart ? " disabled" : ""}>${busy ? "Starting…" : `Start ${esc(SHORT_START[card.kind])}`}</button></div>`;
}

/** The start card. q: { loading, error, estimate, busy, topic, askBuilder, builders: [{ id, label }], built: [id], builtUnknown }. */
export function councilStartCardHtml(q) {
  if (!q) return "";
  const close = `<button type="button" class="cn-x" data-council-cancel data-keep="cn-close" aria-label="Close">${icon("x")}</button>`;
  const shell = (chip, body) => `<section class="hs-card cn-card" data-council-quote aria-label="Council"><header><b>Start a council</b>${chip}${close}</header>${body}</section>`;
  if (q.loading && !q.estimate) return shell("", `<div class="hs-card-b"><p class="muted">Checking the models and their quota…</p></div>`);
  const again = `<button type="button" class="btn sm" data-council-recheck data-keep="cn-recheck"${q.loading ? " disabled" : ""}>Check again</button>`;
  if (!q.estimate) return shell("", `<div class="hs-card-b"><p class="hs-bad" role="alert">${esc(q.error || "The council could not be prepared.")}</p>${again}</div>`);
  const { cards = {}, recommended = null, reason = "" } = q.estimate;
  const first = recommended === "fac" ? "fac" : "hc";
  const locked = Boolean(q.loading || q.stale || (q.askBuilder && !arr(q.built).length && !q.builtUnknown));
  const o = { busy: q.busy, locked };
  const ask = q.askBuilder
    ? `<fieldset class="cn-built" data-council-builder><legend>Who built this change? The builder never checks its own work.</legend>${arr(q.builders).map((b) => `<label class="hs-pick"><input type="checkbox" data-council-built="${esc(b.id)}" data-keep="cn-built-${esc(b.id)}"${arr(q.built).includes(b.id) ? " checked" : ""}> ${esc(b.label)}</label>`).join("")}<label class="hs-pick"><input type="checkbox" data-council-built="" data-keep="cn-built-"${q.builtUnknown ? " checked" : ""}> I did, or another model</label></fieldset>` : "";
  const canFix = Object.values(cards).some((c) => c?.canFix);
  const fix = canFix ? `<label class="hs-pick" data-council-fix-row><input type="checkbox" data-council-fix data-keep="cn-fix"${q.fixOnce === false ? "" : " checked"}> Fix confirmed problems once, in the job's own copy</label>` : "";
  const royal = cards.qrc;
  const outdated = q.stale && !q.loading ? `<p class="cn-out" data-council-stale>The numbers above are from before your last change. ${again}</p>` : "";
  return shell(recommended && COUNCIL_NAMES[recommended] ? `<span class="hs-chip warn" data-council-recommended="${esc(recommended)}">Recommended: ${esc(COUNCIL_NAMES[recommended])}</span>` : "",
    `<div class="hs-card-b">${q.topic ? `<p class="cn-topic">${esc(q.topic.length > 220 ? `${q.topic.slice(0, 219)}…` : q.topic)}</p>` : ""}${reason ? `<p class="muted">${esc(reason)}</p>` : ""}${ask}${fix}`
    + [first, first === "hc" ? "fac" : "hc"].filter((k) => cards[k]).map((k) => councilBlock(cards[k], { ...o, main: k === first })).join("")
    + `${q.error ? `<p class="hs-bad" role="alert">${esc(q.error)}</p>` : ""}${outdated}<p class="muted">${canFix && q.fixOnce !== false ? "The models that check only read. One fix pass may follow. A second one asks you first." : "Councils only read. They never edit files."}</p></div>`
    + (royal ? `<footer class="cn-foot"><div><small>Need maximum depth?</small><small>${esc(royal.name)}: ${esc(effortText(royal.seats))}, ${plural(royal.rounds, "round")}, <span data-council-turns="${royal.turns}">${esc(turnsText(royal))}</span></small>${royal.problem ? `<small class="hs-bad">${esc(royal.problem)}</small>` : ""}</div><button type="button" class="btn sm" data-council-start="qrc" data-keep="cn-start-qrc"${q.busy || locked || !royal.canStart ? " disabled" : ""}>Queen's Royal Council…</button></footer>` : ""));
}

/** The quota warning. Only its own Start button can start Queen's Royal Council. */
export function royalWarningHtml({ card, text } = {}) {
  const tile = (label, value) => `<div><small>${label}</small><span>${esc(value)}</span></div>`;
  return `<form class="modal small cn-royal" role="alertdialog" aria-modal="true" aria-labelledby="cnRoyalT"><header>${icon("gauge")}<h3 id="cnRoyalT">Confirm Queen's Royal Council</h3><span class="hs-chip warn">High quota drain</span></header>`
    + `<p class="cn-warn"><b>Heavy quota warning:</b> ${esc(text || "")}</p>`
    + `<div class="cn-tiles">${tile("Seats", arr(card?.seats).map(seatWithSpeed).join(", "))}${tile("Effort", arr(card?.seats).map((s) => `${s.label}: ${EFFORT_NAMES[s.effort] || "default"}`).join(", "))}${tile("Depth", `${plural(Number(card?.rounds) || 0, "round")}, ${turnsText(card)}`)}${tile("Starts", "Only from your click here")}</div>`
    + (arr(card?.out).length ? `<p class="cn-out">${esc(outText(card.out))}.</p>` : "") + (card?.ultraNote ? `<p class="cn-out">${esc(card.ultraNote)}</p>` : "") + lightningHtml(card?.seats)
    + `<div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button type="submit" class="btn primary" data-royal-start${card?.canStart === false ? " disabled" : ""}>Start Queen's Royal Council</button></div></form>`;
}

/**
 * One start card. deps: { api, toast, modal, rerender(), onStarted(run, input) }.
 * ask(input) shows the card for { projectId, threadId?, topic, stage?, source?, targetHash?, files? }; what the card was made from is what starts.
 */
export function createCouncilLauncher({ api, toast = () => {}, modal = null, rerender = () => {}, onStarted = () => {} }) {
  let q = null;
  const bodyOf = (x) => ({ ...x.input, ...(x.built?.length ? { builtBy: x.built } : {}), ...(Object.values(x.estimate?.cards || {}).some((c) => c?.canFix) ? { fixOnce: x.fixOnce !== false } : {}) });
  async function estimate(mine) {
    mine.loading = true; mine.stale = true; mine.error = ""; const turn = (mine.turn = (mine.turn || 0) + 1); rerender();
    let est = null; let error = "";
    try { est = await api("/api/v2/council/estimate", bodyOf(mine)); } catch (e) { error = e.message; }
    if (q !== mine || mine.turn !== turn) return; // closed, replaced or asked again meanwhile
    mine.loading = false; mine.error = error; if (est) { mine.estimate = est; mine.stale = false; } // a failed look leaves the old numbers on the card, but nothing starts from them
    if (est && !est.builderKnown && !mine.askBuilder) {
      const seats = Object.values(est.cards || {}).flatMap((c) => arr(c.seats));
      mine.askBuilder = true; mine.builders = [...new Map(seats.map((s) => [s.model || s.provider, { id: s.model || s.provider, label: s.label }])).values()];
    }
    rerender();
  }
  /** Only what the card shows for the current choices may start. */
  const ready = (x) => Boolean(x?.estimate && !x.stale && !x.loading && !x.busy);
  async function launch(kind, extra = {}) {
    const mine = q; if (!ready(mine)) return null;
    mine.busy = true; mine.error = ""; rerender();
    try {
      const r = await api("/api/v2/council/run", { ...bodyOf(mine), kind, ...(mine.builtUnknown ? { builderUnknown: true } : {}), ...extra });
      if (q === mine) q = null;
      toast(`${COUNCIL_NAMES[kind]} is in session`, { ms: 2000 });
      onStarted(r?.run || (r?.runId ? { id: r.runId } : null), mine.input);
      return r;
    } catch (e) { mine.busy = false; mine.error = `The council did not start: ${e.message}`; return null; } finally { rerender(); }
  }
  /** The warning first, with a fresh token; the start is the click inside it. */
  async function royal() {
    const mine = q; if (!ready(mine) || mine.asking || !modal) return;
    mine.asking = true; const turn = mine.turn;
    let w = null;
    try { w = await api("/api/v2/council/royal-warning", bodyOf(mine)); } catch (e) { mine.error = e.message; rerender(); }
    mine.asking = false;
    if (!w || q !== mine || mine.turn !== turn) return; // the choices changed while the warning was on its way
    const { back, close } = modal(royalWarningHtml(w));
    const form = back.querySelector("form.cn-royal");
    form.querySelector("[data-x]").onclick = () => close();
    form.querySelector("[data-x]").focus(); // Enter on an open warning must never start it
    form.onsubmit = (ev) => { ev.preventDefault(); close(); launch("qrc", { confirmed: true, confirmToken: w.confirmToken }); };
  }
  return {
    get state() { return q; },
    ask(input) { q = { input: { ...input }, topic: input.topic || "", estimate: null }; return estimate(q); },
    close() { q = null; },
    html: () => councilStartCardHtml(q),
    onClick(e) {
      if (!q) return false;
      if (e.target.closest("[data-council-cancel]")) { q = null; rerender(); return true; }
      if (e.target.closest("[data-council-recheck]")) { if (!q.loading) estimate(q); return true; }
      const b = e.target.closest("[data-council-start]"); if (!b) return false;
      if (b.dataset.councilStart === "qrc") royal(); else launch(b.dataset.councilStart);
      return true;
    },
    onInput(e) {
      if (!q) return false;
      const box = e.target.closest?.("[data-council-built]");
      if (!box) { const fix = e.target.closest?.("[data-council-fix]"); if (!fix) return false; q.fixOnce = fix.checked; rerender(); return true; }
      const id = box.dataset.councilBuilt;
      if (!id) { q.builtUnknown = box.checked; rerender(); return true; }
      q.built = box.checked ? [...new Set([...arr(q.built), id])] : arr(q.built).filter((x) => x !== id);
      estimate(q);
      return true;
    },
  };
}
