// v2.13.0 Settings > Councils: the three councils on the left, the chosen one on the right with its rounds, when it is
// recommended, and its seats. Every seat has its own model (from any added CLI), effort level, switch and remove button.
// The list of models, the reason beside each one that cannot sit now, and the defaults come from GET /api/v2/council/models.
// The *Html functions are pure strings (unit-tested in Node); mountCouncilSettings() edits the dialog's draft, "Save changes" saves it.
import { esc } from "./api.js";
import { arr, effortOptionsHtml, keptServiceTier, lightningSwitchHtml, LIGHTNING_QUOTA, speedInfoOf } from "./shared_utils.js";
import { COUNCIL_NAMES, effortText } from "./council_start.js";

export const COUNCIL_ORDER = Object.freeze(["fac", "hc", "qrc"]);
export const MIN_SEATS = 2;
export const MAX_SEATS = 12;
export const ULTRA_TEXT = "Ultra uses extra quota. Royal-Swarm switches helper agents off for council models, so Ultra works alone here.";
const RECOMMEND = [["small", "Small, low-risk jobs"], ["normal", "Normal and riskier work"], ["any", "Any job"], ["never", "Never: I start it myself"]];
const icon = (id) => `<svg class="cn-ico" aria-hidden="true"><use href="#i-${id}"/></svg>`;
const keyOf = (s) => `${s.provider}::${s.model || ""}`;
const seatsOn = (p) => arr(p?.seats).filter((s) => s.enabled !== false);
const fastSeats = (p) => seatsOn(p).filter((s) => s.serviceTier === "fast").length; // v1.4.0 (MOD-07)
/** The number of model turns, as the server counts them (council_presets.mjs councilTurns; a test keeps them equal). */
export const turnsOf = (rounds, seats) => seats * (rounds > 1 ? rounds + 1 : 1);
export const findModel = (groups, seat) => arr(groups).flatMap((g) => arr(g.models)).find((m) => m.key === keyOf(seat)) || null;
const cliOf = (groups, seat) => arr(groups).find((g) => arr(g.models).some((m) => m.provider === seat.provider))?.label || seat.provider;
const seatLabel = (groups, seat) => findModel(groups, seat)?.label || (seat.model ? seat.model : `${cliOf(groups, seat)} (its default model)`);

/** "4 seats, High effort, 3 rounds, 16 model turns (12 when the builder sits out)". */
export function presetSummary(p) {
  const n = seatsOn(p).length; const t = turnsOf(p.rounds, n);
  return `${n} ${n === 1 ? "seat" : "seats"}, ${effortText(seatsOn(p))}, ${p.rounds} ${p.rounds === 1 ? "round" : "rounds"}, ${t} model turns${p.rounds === 1 ? " + Queen's summary" : ""}${n > MIN_SEATS ? ` (${turnsOf(p.rounds, n - 1)} when one builder sits out)` : ""}${fastSeats(p) ? `, ${fastSeats(p)} with Lightning` : ""}`;
}

/** The model list under a seat: grouped by CLI, with a search box. A model that cannot sit is greyed out and says why. */
export function modelPickerHtml({ groups = null, query = "", current = "", error = "" } = {}) {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (g, m) => { const t = `${g.label} ${m.label} ${m.model}`.toLowerCase(); return words.every((w) => t.includes(w)); };
  const rows = arr(groups).map((g) => {
    const list = arr(g.models).filter((m) => hit(g, m));
    return list.length ? `<div class="cn-mgrp" role="group" aria-label="${esc(g.label)}"><h5>${esc(g.label)}</h5>${list.map((m) => `<button type="button" class="cn-model${m.key === current ? " on" : ""}" data-cn-pick="${esc(m.key)}" aria-pressed="${m.key === current}"${m.reason ? " disabled" : ""}><span>${esc(m.label)}</span>${m.reason ? `<small>${esc(m.reason)}</small>` : ""}</button>`).join("")}</div>` : "";
  }).join("");
  return `<div class="cn-picker" data-cn-picker><input type="search" data-cn-search value="${esc(query)}" placeholder="Search models" aria-label="Search models" autocomplete="off" spellcheck="false"><div class="cn-mlist" data-cn-list>${error ? `<p class="hs-bad">${esc(error)}</p>` : !groups ? `<p class="muted">Loading the models…</p>` : rows || `<p class="muted">No model matches.</p>`}</div></div>`;
}

function seatRowHtml(seat, { groups, open, query, error, locked }) {
  const m = findModel(groups, seat); const label = seatLabel(groups, seat);
  const efforts = m ? arr(m.efforts) : groups ? null : [seat.effort].filter(Boolean);
  const none = Array.isArray(efforts) && !efforts.length;
  const id = esc(seat.id);
  const speed = groups ? speedInfoOf(m, seat.serviceTier === "fast") : { supported: seat.serviceTier === "fast", hint: LIGHTNING_QUOTA }; // the list is still loading
  return `<div class="cn-seat${seat.enabled === false ? " off" : ""}" data-cn-seat="${id}"><input type="checkbox" class="sw" data-cn-on="${id}" aria-label="Use ${esc(label)}"${seat.enabled === false ? "" : " checked"}>`
    + `<button type="button" class="cn-open" data-cn-open="${id}" aria-expanded="${Boolean(open)}"${m?.reason ? ` aria-describedby="cnWhy-${id}"` : ""}><span>${esc(label)}</span>${icon(open ? "chev-up" : "chev-down")}</button>`
    + `<select data-cn-effort="${id}" aria-label="Effort of ${esc(label)}"${none ? " disabled" : ""}>${none ? `<option value="">No effort setting</option>` : effortOptionsHtml(efforts, seat.effort || "")}</select>`
    + `<button type="button" class="cn-x" data-cn-remove="${id}" aria-label="Remove ${esc(label)}"${locked ? " disabled" : ""}>${icon("x")}</button>${m?.reason ? `<small class="cn-why" id="cnWhy-${id}" data-cn-why>${esc(m.reason)}</small>` : ""}${lightningSwitchHtml(speed, seat, `data-cn-fast="${id}"`, { label: "Lightning" })}${open ? modelPickerHtml({ groups, query, current: keyOf(seat), error }) : ""}</div>`;
}

/** The whole page. ui: { kind, open: seatId | "+" | null, query, groups, error, note }. */
export function councilSettingsHtml(council, ui = {}) {
  const kind = COUNCIL_ORDER.includes(ui.kind) ? ui.kind : "hc";
  const p = council?.presets?.[kind]; if (!p) return `<p class="muted">Loading…</p>`;
  const cards = COUNCIL_ORDER.map((k) => { const x = council.presets[k]; const n = seatsOn(x).length;
    return `<button type="button" class="cn-kind${k === kind ? " on" : ""}" data-cn-kind="${k}" aria-pressed="${k === kind}"><b>${esc(COUNCIL_NAMES[k])}</b><small>${esc(effortText(seatsOn(x)))} · ${x.rounds} ${x.rounds === 1 ? "round" : "rounds"} · ${turnsOf(x.rounds, n)} turns</small>${k === "qrc" ? `<span class="hs-chip warn">Quota warning</span>` : ""}</button>`; }).join("");
  const n = seatsOn(p).length; const adding = ui.open === "+";
  const when = kind === "qrc"
    ? `<div class="cn-line"><span>When recommended</span><b class="cn-fixed">Never. It only starts from your own click after a quota warning.</b></div>`
    : `<label class="cn-line"><span>When recommended</span><select data-cn-recommend>${RECOMMEND.map(([v, l]) => `<option value="${v}"${p.recommend === v ? " selected" : ""}>${l}</option>`).join("")}</select></label>`;
  return `<div class="cn-set"><div class="cn-kinds" role="group" aria-label="Councils">${cards}</div><section class="cn-pane" data-cn-pane="${kind}"><header><h3>${esc(COUNCIL_NAMES[kind])}</h3><button type="button" class="btn sm" data-cn-reset${ui.defaults ? "" : " disabled"}>Reset to defaults</button></header>`
    + `<p class="cn-sum" data-cn-summary>${esc(presetSummary(p))}</p>`
    + `<div class="cn-line"><span>Rounds</span><div class="cn-seg" role="group" aria-label="Rounds">${[1, 3, 5].map((r) => `<button type="button" data-cn-rounds="${r}" aria-pressed="${p.rounds === r}">${r}</button>`).join("")}</div></div>`
    + `<p class="muted cn-help">${p.rounds === 1 ? "Every model answers alone, then Queen Bee combines the answers. Nobody signs it." : `The last round has two passes: all models edit one shared plan, then each one signs the exact final text or objects.`}</p>${when}`
    + `<h4>Models and effort</h4><div class="cn-seats-l">${arr(p.seats).map((s) => seatRowHtml(s, { ...ui, open: ui.open === s.id, locked: s.enabled !== false && n <= MIN_SEATS })).join("")}</div>`
    + (adding ? `<div class="cn-seat add">${modelPickerHtml({ groups: ui.groups, query: ui.query, error: ui.error })}</div>` : "")
    + `<div class="cn-addrow"><button type="button" class="btn sm" data-cn-add aria-expanded="${adding}"${arr(p.seats).length >= MAX_SEATS ? " disabled" : ""}>${adding ? "Close the list" : "+ Add model"}</button><span class="muted">At least ${MIN_SEATS} models</span></div>`
    + `${ui.note ? `<p class="hs-bad" role="alert">${esc(ui.note)}</p>` : ""}${seatsOn(p).some((s) => s.effort === "ultra") ? `<p class="cn-out" data-cn-ultra>${ULTRA_TEXT}</p>` : ""}${fastSeats(p) ? `<p class="cn-out" data-cn-lightning>Lightning: ${LIGHTNING_QUOTA} on every turn of its seat.</p>` : ""}</section></div>`;
}

/** The level a seat gets with a new model: its own when the model has it, else this council's default, else the model's top one (never Ultra by itself). */
export function effortFor(model, wanted, fallback) {
  const list = arr(model?.efforts); if (!list.length) return null;
  return [wanted, fallback].find((e) => e && list.includes(e)) || list.filter((e) => e !== "ultra").at(-1) || null;
}

/** Page logic. host = the page element; getCouncil() = the dialog's draft.council; it is edited in place and saved by the dialog. */
export function mountCouncilSettings(host, { api, getCouncil, onChange = () => {} }) {
  const ui = { kind: "hc", open: null, query: "", groups: null, defaults: null, error: "", note: "" };
  const preset = () => getCouncil().presets[ui.kind];
  function draw(focus = "") {
    host.innerHTML = councilSettingsHtml(getCouncil(), ui);
    if (focus) host.querySelector(focus)?.focus({ preventScroll: true });
  }
  const changed = (focus) => { onChange(); draw(focus); };
  const attr = (name, v) => `[${name}="${CSS.escape(v)}"]`;
  function pick(key) {
    const m = arr(ui.groups).flatMap((g) => arr(g.models)).find((x) => x.key === key); if (!m || m.reason) return;
    const p = preset(); const base = { fac: "medium", hc: "high", qrc: "max" }[ui.kind];
    let id = ui.open;
    if (id === "+") {
      id = `seat_${Math.random().toString(36).slice(2, 8)}`;
      p.seats.push({ id, provider: m.provider, model: m.model, effort: effortFor(m, base, base), enabled: true });
    } else {
      const s = p.seats.find((x) => x.id === id); if (!s) return;
      const seatOf = (x) => ({ providerId: x.provider, model: x.model, serviceTier: x.serviceTier }); const keep = keptServiceTier(seatOf(s), seatOf(m), speedInfoOf(m).supported);
      Object.assign(s, { provider: m.provider, model: m.model, effort: effortFor(m, s.effort, base) });
      if (!keep.serviceTier) delete s.serviceTier; // v1.4.0 (MOD-07): Object.assign alone would leave it on a model that cannot
    }
    ui.open = null; ui.query = ""; ui.note = "";
    changed(attr("data-cn-open", id));
  }
  host.onclick = (e) => {
    const at = (s) => e.target.closest(s); let b;
    if ((b = at("[data-cn-kind]"))) { Object.assign(ui, { kind: b.dataset.cnKind, open: null, query: "", note: "" }); draw(attr("data-cn-kind", ui.kind)); }
    else if ((b = at("[data-cn-rounds]"))) { preset().rounds = Number(b.dataset.cnRounds); changed(attr("data-cn-rounds", b.dataset.cnRounds)); }
    else if ((b = at("[data-cn-pick]"))) pick(b.dataset.cnPick);
    else if ((b = at("[data-cn-open]"))) { ui.open = ui.open === b.dataset.cnOpen ? null : b.dataset.cnOpen; ui.query = ""; draw(ui.open ? "[data-cn-search]" : attr("data-cn-open", b.dataset.cnOpen)); }
    else if (at("[data-cn-add]")) { ui.open = ui.open === "+" ? null : "+"; ui.query = ""; draw(ui.open ? "[data-cn-search]" : "[data-cn-add]"); }
    else if ((b = at("[data-cn-remove]"))) { const p = preset(); p.seats = p.seats.filter((s) => s.id !== b.dataset.cnRemove); ui.open = null; ui.note = ""; changed("[data-cn-add]"); }
    else if (at("[data-cn-reset]") && ui.defaults) { getCouncil().presets[ui.kind] = structuredClone(ui.defaults.presets[ui.kind]); ui.open = null; ui.note = ""; changed("[data-cn-reset]"); }
  };
  host.onchange = (e) => {
    const t = e.target; const p = preset(); const seat = (id) => p.seats.find((s) => s.id === id);
    if (t.matches("[data-cn-on]")) {
      const s = seat(t.dataset.cnOn);
      ui.note = !t.checked && seatsOn(p).length <= MIN_SEATS ? `A council needs at least ${MIN_SEATS} models. Switch another one on first.` : "";
      if (!ui.note) s.enabled = t.checked;
      changed(attr("data-cn-on", s.id));
    } else if (t.matches("[data-cn-effort]")) { seat(t.dataset.cnEffort).effort = t.value || null; changed(attr("data-cn-effort", t.dataset.cnEffort)); }
    else if (t.matches("[data-cn-fast]")) { const s = seat(t.dataset.cnFast); if (t.checked) s.serviceTier = "fast"; else delete s.serviceTier; changed(attr("data-cn-fast", s.id)); }
    else if (t.matches("[data-cn-recommend]")) { p.recommend = t.value; changed("[data-cn-recommend]"); }
  };
  host.oninput = (e) => {
    if (!e.target.matches("[data-cn-search]")) return;
    ui.query = e.target.value; // only the list is drawn again, so the search box keeps its caret
    const seat = preset().seats.find((s) => s.id === ui.open);
    const box = document.createElement("div"); box.innerHTML = modelPickerHtml({ groups: ui.groups, query: ui.query, current: seat ? keyOf(seat) : "", error: ui.error });
    host.querySelector("[data-cn-list]").replaceWith(box.querySelector("[data-cn-list]"));
  };
  host.onkeydown = (e) => { // Escape closes the open list, not the whole dialog
    if (e.key !== "Escape" || !ui.open) return;
    e.preventDefault(); e.stopPropagation();
    const id = ui.open; ui.open = null; draw(id === "+" ? "[data-cn-add]" : attr("data-cn-open", id));
  };
  draw();
  return api("/api/v2/council/models").then((r) => { ui.groups = arr(r?.groups); ui.defaults = r?.defaults || null; ui.error = ""; }, (e) => { ui.error = `The models could not be loaded: ${e.message}`; })
    .then(() => { if (host.isConnected && host.querySelector("[data-cn-pane]")) draw(host.contains(document.activeElement) && document.activeElement.matches("[data-cn-search]") ? "[data-cn-search]" : ""); });
}
