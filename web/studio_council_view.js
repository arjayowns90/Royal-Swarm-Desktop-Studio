// v2.6.0 / v2.13.0 Studio > Council, and the same run as a card in the chat: live rounds (1, 3 or 5, the last one in Pass A and
// Pass B), one status per seat, every answer one click away, and what still needs the user's decision with both sides next to
// each other. Weights are shown as information and settle nothing (HST-21). A run only starts from a click on the start card.
// The *Html functions are pure strings (unit-tested in Node); createCouncilPane() owns loading and clicks.
import { esc } from "./api.js";
import { arr } from "./shared_utils.js";
import { COUNCIL_NAMES, createCouncilLauncher, effortText } from "./council_start.js";
import { createContactSheets } from "./contact_sheet.js";
import { FORM_STAGES, qaRunHtml, stageAsk, stageFieldsHtml, stageInput, STAGE_NAMES, stageOutcomeHtml } from "./council_stages_view.js";

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const icon = (id) => `<svg class="cn-ico" aria-hidden="true"><use href="#i-${id}"/></svg>`;
const STATUS = { running: ["run", "In session"], done: ["ok", "Done"], needs_user_decision: ["warn", "Needs your decision"], accepted: ["ok", "You accepted"], rejected: ["off", "You rejected"], failed: ["bad", "Failed"], cancelled: ["off", "Cancelled"], interrupted: ["off", "Interrupted"] };
const SEAT = { skipped: ["off", "Sits out"], running: ["run", "Working"], done: ["ok", "Done"], failed: ["bad", "Failed"], timed_out: ["bad", "Stopped early"], partial: ["warn", "Partial answer"], cancelled: ["off", "Stopped"], interrupted: ["off", "Interrupted"] };
const SIGN = { signed: ["ok", "Signed off"], objected: ["warn", "Objected"], other_text: ["warn", "Wants other wording"], missing: ["bad", "Did not sign"] };
const SECTION_LABEL = { decision: "Decision", evidence: "Evidence", roadmap: "Roadmap", risks: "Risks" };
const AGREE = { agreed: ["ok", "Agreed"], majority: ["warn", "Not everybody agrees"], split: ["warn", "Split"], conflict: ["bad", "Conflict"], empty: ["off", "Empty"] };
const VERB = { 1: "Answers", 2: "Critique", 3: "Reviews of the reviews", 4: "Push-backs" };

/** The code changed since the council read it: both hashes are known and differ. */
export const isRunOutdated = (run, currentHash) => Boolean(run?.targetHash && currentHash && run.targetHash !== currentHash);

/** Every step of this run and how far it is. A run saved before v2.13.0 has no list of steps: it had three rounds. */
export function councilProgress(run) {
  const res = run?.result || {}; const running = run?.status === "running";
  const steps = arr(res.steps).length ? res.steps.map(String) : ["1", "2", "3A", "3B"];
  const seen = new Map(arr(res.rounds || run?.rounds).map((r) => [String(r?.round ?? ""), arr(r?.outputs)]));
  const busy = (id) => seen.get(id).some((o) => o.status === "running");
  const next = steps.find((id) => !seen.has(id) || (running && busy(id)));
  const out = steps.map((id) => {
    const pass = /[AB]$/.exec(id)?.[0];
    return { id, label: `Round ${parseInt(id, 10)}${pass ? `, Pass ${pass}` : ""}`, verb: pass === "A" ? "Shared plan" : pass === "B" ? "Sign-off" : VERB[id] || "", state: running && next === id ? "active" : seen.has(id) ? "done" : "todo" };
  });
  if (steps.length === 1) out.push({ id: "Q", label: "Queen Bee", verb: "Summary", state: res.summary?.text || res.summary?.chars ? "done" : running && !next ? "active" : "todo" });
  return out;
}

const seatNames = (res) => new Map([...arr(res.seats), ...arr(res.excluded)].map((s) => [s.id, s.label || s.id]));

/** One pill per seat: what it does now, and after the last pass whether it signed. */
export function councilSeatsHtml(run) {
  const res = run?.result || {}; const signs = new Map(arr(res.signoffs).map((s) => [s.seat, s]));
  const pills = arr(res.seats).map((s) => {
    const st = res.seatStates?.[s.id]; const sign = signs.get(s.id);
    const [cls, text] = (sign && SIGN[sign.status]) || SEAT[st?.status] || ["", ""];
    const why = sign?.status === "signed" ? "" : sign?.reason || st?.error || "";
    return `<span class="hs-chip ${cls}" data-seat-state="${esc(sign?.status || st?.status || "")}"${why ? ` data-tip="${esc(why)}"` : ""}>${esc(s.label || s.id)}${text ? ` · ${text}` : ""}</span>`;
  });
  const out = arr(res.excluded).map((o) => `<span class="hs-chip off" data-seat-state="skipped" data-tip="${esc(o.reason)}">${esc(o.label || o.id)} · ${o.builder ? "Sits out (built this)" : `Sits out (${esc(o.reason)})`}</span>`);
  return pills.length + out.length ? `<div class="hs-seats" data-council-seats>${pills.join("")}${out.join("")}</div>` : "";
}

/** The headcount beside the weighted score, plus everyone who voted for something else. */
export function councilTallyHtml(tally) {
  if (!tally) return "";
  const w = tally.weighted || {}; const holdouts = arr(tally.holdouts); const abst = arr(tally.abstained);
  const verdict = tally.tie ? "Tie: you decide" : tally.unanimous ? "All agree" : "Not all agree";
  return `<div class="hs-tally" data-council-tally><div class="hs-tally-v ${tally.unanimous ? "ok" : "warn"}"><small>Votes</small><b>${esc(verdict)}</b>${tally.winner ? `<span>${esc(tally.winner)}</span>` : ""}</div>`
    + `<div><small>Headcount</small><b data-headcount>${esc(tally.headcount ?? "—")}</b><span>one seat, one vote</span></div>`
    + `<div><small>Weighted</small><b data-weighted>${w.total ? `${esc(num(w.for))} / ${esc(num(w.total))}` : "—"}</b><span>${w.total ? `${Math.round(num(w.pct))}%, for information only` : "no votes yet"}</span></div></div>`
    + (holdouts.length ? `<div class="hs-dissent" data-council-dissent><h5>Did not agree (${holdouts.length})</h5>${holdouts.map((h) => `<div><b>${esc(h.seatLabel || h.label || h.seat)}</b>${h.choice ? ` voted ${esc(h.choice)}` : ""}${h.reason ? `: ${esc(h.reason)}` : ""}</div>`).join("")}</div>` : "")
    + (abst.length ? `<div class="muted hs-abst">No vote: ${esc(abst.map((a) => (typeof a === "string" ? a : a?.label || a?.seat || "")).filter(Boolean).join(", "))}</div>` : "");
}

const versionsOf = (sec) => [...arr(sec?.proposals), ...arr(sec?.alternatives).map((a) => ({ text: a.text, seats: [a.seat], fresh: true, reason: a.reason }))];
/** Sections with more than one version on the table. */
const openSections = (res) => Object.entries(res.plan?.sections || {}).filter(([, s]) => s && s.status !== "empty" && versionsOf(s).length > 1);
/** The version that is ticked: the user's pick, else the text most seats stand behind. A split starts with none. */
const pickedOf = (key, sec, picks) => (Number.isInteger(picks?.[key]) ? picks[key] : sec.status === "split" ? null : arr(sec.proposals).findIndex((g) => g.text === sec.text));

/** What the user has to decide: the answer beside every objection, both versions of a split, and the three choices. */
export function councilDecisionHtml(run, { picks = {}, busy = false, error = "", missed = false } = {}) {
  const res = run?.result || {}; if (run?.status !== "needs_user_decision") return "";
  const waiting = run.light === true; // a live update without the texts: nobody decides about an answer that is not on the screen yet
  const names = seatNames(res); const name = (id) => names.get(id) || id;
  const against = arr(res.signoffs).filter((s) => s.status === "objected" || s.status === "other_text");
  const open = openSections(res); const splits = open.filter(([, s]) => s.status === "split");
  const missing = splits.filter(([k, s]) => pickedOf(k, s, picks) === null);
  const signed = arr(res.signoffs).filter((s) => s.status === "signed").length;
  const answer = res.finalText || res.summary?.text || "";
  const points = arr(res.openPoints).map((p) => `<li>${esc(p.text)}</li>`).join("");
  const sides = against.length
    ? `<div class="cn-sides" data-council-sides><section><h5>Answer${arr(res.signoffs).length ? ` (${signed} signed off)` : ""}</h5><div class="hs-ctext">${esc(answer || "No common text")}</div></section>${against.map((s) => {
      const other = Object.entries(res.plan?.positions?.[s.seat] || {}).filter(([k, t]) => t && t !== res.plan.sections[k]?.text);
      return `<section class="against" data-council-objection="${esc(s.seat)}"><h5>${s.status === "objected" ? "Objection" : "Other wording"}: ${esc(name(s.seat))}</h5><div class="hs-ctext">${esc(s.reason || "")}</div>${other.map(([k, t]) => `<h6>${esc(SECTION_LABEL[k] || k)}</h6><div class="hs-ctext">${esc(t)}</div>`).join("")}</section>`;
    }).join("")}</div>` : "";
  const versions = open.map(([k, s]) => { const on = pickedOf(k, s, picks);
    return `<fieldset class="cn-pickset" data-council-versions="${esc(k)}"><legend>${esc(SECTION_LABEL[k] || k)}${s.status === "split" ? `: no version has most seats behind it. Pick one.` : ": keep this version, or pick another"}</legend><div class="cn-sides">${versionsOf(s).map((v, i) => `<label class="cn-version${i === on ? " on" : ""}"><span><input type="radio" name="cn-${esc(run.id)}-${esc(k)}" data-council-pick="${esc(k)}" data-run="${esc(run.id)}" value="${i}" data-keep="cn-pick-${esc(k)}-${i}"${i === on ? " checked" : ""}> <b>${esc(arr(v.seats).map(name).join(", ") || "Version")}</b>${v.fresh ? ` <small>new wording, not seen by the others</small>` : ""}</span><div class="hs-ctext">${esc(v.text)}</div></label>`).join("")}</div></fieldset>`; }).join("");
  const off = busy || waiting ? " disabled" : "";
  const load = !waiting ? "" : missed ? `<small class="hs-bad">The whole answer could not be loaded.</small> <button type="button" class="btn sm" data-council-refetch="${esc(run.id)}">Load again</button>` : `<small class="muted">Loading the whole answer…</small>`;
  return `<section class="cn-decide" data-council-decide="${esc(run.id)}"><h4>You decide</h4>${points ? `<ul>${points}</ul>` : ""}${sides}${versions}${error ? `<p class="hs-bad" role="alert">${esc(error)}</p>` : ""}`
    + `<div class="cn-acts"><button type="button" class="btn sm primary" data-council-choice="accept" data-run="${esc(run.id)}" data-keep="cn-accept"${busy || waiting || missing.length ? " disabled" : ""}>${busy ? "Saving…" : "Accept answer"}</button>${against.map((s) => `<button type="button" class="btn sm" data-council-choice="follow" data-seat="${esc(s.seat)}" data-run="${esc(run.id)}" data-keep="cn-follow-${esc(s.seat)}"${off}>Follow ${esc(name(s.seat))}</button>`).join("")}<button type="button" class="btn sm" data-council-choice="reject" data-run="${esc(run.id)}" data-keep="cn-reject"${off}>Reject</button>${load}${missing.length && !waiting ? `<small class="muted">Pick a version of ${esc(missing.map(([k]) => (SECTION_LABEL[k] || k).toLowerCase()).join(" and "))} first.</small>` : ""}</div></section>`;
}

/** Every answer of every round, closed until somebody opens it. */
function answersHtml(res, name) {
  if (!arr(res.rounds).length) return "";
  return `<details class="hs-transcript"${res.kind === "fac" && !res.summary?.text && !res.summary?.chars ? " open" : ""} data-keep-open="council-answers"><summary>All answers</summary>${res.rounds.map((r) => `<h5>Round ${esc(String(r.round).replace(/([AB])$/, ", Pass $1"))}</h5>${arr(r.outputs).map((o) => {
    const [cls, label] = SEAT[o.status] || ["", ""];
    return `<div class="hs-out"><b>${esc(name(o.seat))}</b>${label && o.status !== "done" ? ` <span class="hs-chip ${cls}">${label}</span>` : ""}${o.error ? ` <small class="hs-bad">${esc(o.error)}</small>` : ""}${o.text ? `<pre>${esc(o.text)}</pre>` : o.chars ? `<p class="muted">Loading the answer…</p>` : ""}</div>`;
  }).join("")}`).join("")}</details>`;
}

export function councilRunHtml(run, { currentHash = null, picks = {}, busy = false, error = "", missed = false, sheetView, pictureUrl } = {}) {
  if (!run) return `<div class="hs-empty"><b>No council run selected</b><span>Pick a run on the left, or describe a question and choose a council.</span></div>`;
  const [cls, label] = STATUS[run.status] || ["off", run.status || "Unknown"];
  const res = run.result || {}; const names = seatNames(res); const name = (id) => names.get(id) || id || "";
  const tally = res.tally ? { ...res.tally, holdouts: arr(res.tally.holdouts).map((h) => ({ ...h, seatLabel: name(h.seat) })), abstained: arr(res.tally.abstained).map((a) => name(typeof a === "string" ? a : a?.seat)) } : null;
  const steps = councilProgress(run);
  const facts = res.turns ? `<p class="muted cn-facts">${esc(res.name || COUNCIL_NAMES[res.kind] || "Council")} · ${STAGE_NAMES[res.stage] || "Planning"} · ${res.roundsTotal} ${res.roundsTotal === 1 ? "round" : "rounds"} · ${run.status === "running" ? `turn ${num(res.turnsUsed)} of ${num(res.turns)}` : `${num(res.turnsUsed)} model turns`} · ${esc(effortText(res.seats))}</p>` : "";
  const deciding = councilDecisionHtml(run, { picks, busy, error, missed });
  const d = res.decision;
  const decided = d ? `<section class="hs-csec cn-decided" data-council-decided="${esc(d.choice)}"><h4>${d.choice === "reject" ? "You rejected this answer" : d.choice === "follow" ? `You followed ${esc(name(d.seat))}` : "You accepted this answer"}</h4>${d.finalText ? `<div class="hs-ctext">${esc(d.finalText)}</div>` : ""}</section>` : "";
  const summary = res.summary ? `<section class="hs-csec" data-council-summary><h4>${esc(res.summary.label || "Summary")}</h4>${res.summary.text ? `<div class="hs-ctext">${esc(res.summary.text)}</div>` : res.summary.status === "running" ? `<p class="muted">Queen Bee is combining the answers…</p>` : res.summary.chars ? `<p class="muted">Loading the answer…</p>` : `<p class="muted">There is no summary: ${esc(res.summary.error || "Queen Bee could not write it")}. Read the answers below.</p>`}</section>` : "";
  const sections = Object.entries(res.plan?.sections || {}).filter(([, s]) => s && s.status !== "empty" && (s.text || s.status) && !(deciding && versionsOf(s).length > 1));
  return `<article class="hs-crun" data-council-run="${esc(run.id)}"><header><h3>${esc(run.topic || "Council run")}</h3><span class="hs-chip ${cls}" data-council-status="${esc(run.status || "")}">${esc(label)}</span>${isRunOutdated(run, currentHash) ? `<span class="hs-chip warn" data-council-outdated data-tip="The code changed after the council read it. Run it again for a current verdict.">Outdated</span>` : ""}${run.status === "running" ? `<button type="button" class="btn sm" data-council-stop data-keep="cn-stop">${icon("stop")} Stop</button>` : ""}</header>${facts}`
    + (res.qa ? "" : `<ol class="hs-rounds" style="--n:${steps.length}" aria-label="Council progress">${steps.map((r) => `<li class="${r.state}" data-round="${r.id}"><b>${r.label}</b><span>${r.verb}</span></li>`).join("")}</ol>`)
    + councilSeatsHtml(run) + (res.headline ? `<p class="hs-headline">${esc(res.headline)}</p>` : "")
    + (run.error || res.message ? `<div class="hs-err">${esc(run.error || res.message)}</div>` : "")
    + decided + deciding + stageOutcomeHtml(run) + qaRunHtml(run, { sheetView, pictureUrl }) + summary + councilTallyHtml(tally)
    + sections.map(([k, s]) => { const [c, l] = AGREE[s.status] || ["off", s.status || ""]; return `<section class="hs-csec"><h4>${esc(SECTION_LABEL[k] || k)}${l ? ` <span class="hs-chip ${c}">${esc(l)}</span>` : ""}</h4><div class="hs-ctext">${esc(s.text || "—")}</div>${arr(s.holdouts).length ? `<small class="muted">Not behind it: ${esc(s.holdouts.map((h) => name(typeof h === "string" ? h : h?.seat)).filter(Boolean).join(", "))}</small>` : ""}</section>`; }).join("")
    + (arr(res.failures).length ? `<div class="hs-dissent"><h5>Seats that could not finish a round</h5>${res.failures.map((f) => `<div><b>${esc(name(f.seat))}</b> · round ${esc(f.round)}${f.reason ? `: ${esc(f.reason)}` : ""}</div>`).join("")}</div>` : "")
    + answersHtml(res, name) + `</article>`;
}

export function councilViewHtml({ runs = [], run = null, topic = "", stage = "planning", files = "", pictures = "", release = "", bugs = "", sheetView, pictureUrl, quote = "", currentHash = null, hasProject = true, loading = false, error = "", picks = {}, busy = false, decideError = "", missed = false } = {}) {
  if (!hasProject) return `<div class="hs-empty"><b>Open a project first</b><span>The council works on one project at a time.</span></div>`;
  const list = arr(runs);
  const [question, hint] = stageAsk(stage);
  return `<div class="hs-council"><aside class="hs-cside"><form data-council-form><div class="cn-seg wide" role="group" aria-label="What the council does">${FORM_STAGES.map(([v, l]) => `<button type="button" data-council-stage="${v}" data-keep="cn-stage-${v}" aria-pressed="${v === stage}">${l}</button>`).join("")}</div>`
    + `<label for="hsCouncilTopic">${question}</label><textarea id="hsCouncilTopic" data-keep="council-topic" data-council-topic rows="3" maxlength="4000" placeholder="${esc(hint)}">${esc(topic)}</textarea>`
    + stageFieldsHtml(stage, { files, pictures, release, bugs })
    + `<button type="submit" class="btn sm" data-council-estimate data-keep="cn-estimate">Choose a council</button></form>`
    + `<div class="hs-clist" data-keep-scroll="council-list">${error ? `<div class="hs-err">${esc(error)} <button type="button" class="btn sm" data-council-reload>Retry</button></div>` : ""}${list.map((r) => { const [cls, label] = STATUS[r.status] || ["off", r.status || ""]; return `<button type="button" class="hs-crow${run?.id === r.id && !quote ? " on" : ""}" data-council-open="${esc(r.id)}" aria-pressed="${run?.id === r.id && !quote}"><span>${esc(r.topic || "Council run")}</span><small><i class="hs-dot ${cls}"></i>${esc(label)}${isRunOutdated(r, currentHash) ? " · Outdated" : ""}${r.headline ? ` · ${esc(r.headline)}` : ""}</small></button>`; }).join("") || (error ? "" : `<div class="muted hs-none">${loading ? "Loading runs…" : "No council runs yet."}</div>`)}</div></aside>`
    + `<main class="hs-cmain" data-keep-scroll="council-main">${quote || councilRunHtml(run, { currentHash, picks, busy, missed, error: decideError, sheetView, pictureUrl })}</main></div>`;
}

/** Project files a chat text points at ("@docs/plan.md"). A plain @name is not a file. */
export const filesInText = (text) => [...new Set([...String(text || "").matchAll(/(?:^|\s)@([^\s@]*[./\\][^\s@]*)/g)].map((m) => m[1].replace(/[.,;:!?)]+$/, "")).filter(Boolean))];
/** As many as the server takes (MAX_CHOSEN_FILES in council_evidence.mjs). */
export const MAX_COUNCIL_FILES = 40;

/**
 * State + clicks of the Council sub-view and of the council cards in the chat.
 * deps: { api, toast, modal, getProjectId(), getThreadId(), getCurrentHash(), rerender(), onChatChange(), useBrief(text), urlOf(apiPath) }.
 */
export function createCouncilPane({ api, toast, modal = null, getProjectId, getThreadId = () => null, getCurrentHash = () => null, rerender, onChatChange = () => {}, useBrief = () => {}, urlOf = (p) => p }) {
  const fresh = (pid) => ({ pid, runs: [], full: new Map(), sel: null, topic: "", files: "", pictures: "", release: "", bugs: "", stage: "planning", picks: {}, deciding: null, decideError: "", loaded: false, loading: false, error: "", fetching: new Set(), again: new Set(), missed: new Set(), here: new Set(), hidden: new Set() });
  let s = fresh(null);
  const both = () => { rerender(); onChatChange(); };
  const sheets = createContactSheets({ rerender: both });
  const pics = { sheetView: sheets.view, pictureUrl: (id, round, which) => urlOf(`/api/v2/council/pictures/${encodeURIComponent(id)}?round=${Number(round)}&n=${encodeURIComponent(which)}`) };
  /** The question box of the Studio tab is emptied only by its own start, and only while it still holds that question. */
  const started = (own) => (run, input) => { if (!run?.id) return; const st = sync(); apply({ projectId: input.projectId, run }); if (st.pid === input.projectId) { st.sel = run.id; st.here.add(run.id); if (own && st.topic.trim() === String(input.topic || "").trim()) st.topic = ""; } };
  const pane = createCouncilLauncher({ api, toast, modal, rerender: () => rerender(), onStarted: started(true) });
  const chat = createCouncilLauncher({ api, toast, modal, rerender: () => onChatChange(), onStarted: started(false) });
  const sync = () => { const pid = getProjectId() || null; if (s.pid !== pid) { s = fresh(pid); pane.close(); chat.close(); } return s; };
  const rowOf = (st, id) => st.full.get(id) || st.runs.find((r) => r.id === id) || null;

  async function load(force = false) {
    const st = sync(); if (!st.pid || st.loading || (st.loaded && !force)) return;
    st.loading = true; st.error = "";
    try { st.runs = arr((await api(`/api/v2/council/runs?projectId=${encodeURIComponent(st.pid)}`))?.runs); if (!st.sel && st.runs[0]) st.sel = st.runs[0].id; } catch (e) { st.error = `Council runs could not be loaded: ${e.message}`; }
    st.loaded = true; st.loading = false;
    if (s === st) { both(); if (st.sel) fetchRun(st.sel); }
  }
  /** The saved run with every answer in it. Live updates come without the texts. */
  async function fetchRun(id) {
    const st = sync(); if (st.fetching.has(id)) { st.again.add(id); return; }
    st.fetching.add(id); st.again.delete(id); let old = false;
    try {
      const r = (await api(`/api/v2/council/runs/${encodeURIComponent(id)}`))?.run;
      // An update that came meanwhile is newer than this answer, unless the answer says that it already knows it.
      old = st.again.has(id) && !(Number(r?.updatedAt) >= Number(st.full.get(id)?.updatedAt));
      if (r && !old) st.full.set(id, r);
      st.missed.delete(id);
    } catch (e) { st.missed.add(id); toast(`Council run: ${e.message}`, { error: true }); } // the chat does not ask again by itself
    st.fetching.delete(id); st.again.delete(id);
    if (s !== st) return;
    if (old) return fetchRun(id);
    both();
  }
  function openRun(id) {
    const st = sync(); st.sel = id; st.decideError = ""; pane.close(); rerender();
    const run = st.full.get(id); if (!run?.result || run.light) return fetchRun(id);
  }
  /** SSE council_update { projectId, run }. */
  function apply(d) {
    const st = sync(); if (!d?.run?.id || d.projectId !== st.pid) return false;
    const { id } = d.run; const i = st.runs.findIndex((r) => r.id === id); const row = { ...d.run, headline: d.run.headline ?? d.run.result?.headline ?? null };
    if (i >= 0) st.runs[i] = { ...st.runs[i], ...row }; else st.runs.unshift(row);
    if (!st.sel) st.sel = id;
    if (d.run.status === "running") st.here.add(id);
    const old = st.full.get(id); const text = new Map(arr(old?.result?.rounds).flatMap((r) => arr(r.outputs).filter((o) => o.text).map((o) => [`${r.round}|${o.seat}`, o.text])));
    if (st.fetching.has(id)) st.again.add(id);
    // A live update carries no texts: what was read before stays until the whole run is here.
    const result = d.run.result && d.run.light ? { ...old?.result, ...d.run.result, ...(d.run.result.summary ? { summary: { ...old?.result?.summary, ...d.run.result.summary } } : {}), rounds: arr(d.run.result.rounds).map((r) => ({ ...r, outputs: arr(r.outputs).map((o) => ({ ...o, text: text.get(`${r.round}|${o.seat}`) })) })) } : d.run.result || old?.result;
    st.full.set(id, { ...old, ...d.run, result });
    const unread = Boolean(result?.summary?.chars && !result.summary.text) || arr(result?.rounds).some((r) => arr(r.outputs).some((o) => o.status !== "running" && o.chars && !o.text));
    if (d.run.light && (d.run.status !== "running" || (st.sel === id && unread))) fetchRun(id);
    onChatChange();
    return true;
  }
  async function decide(id, choice, seat) {
    const st = sync(); if (st.deciding) return;
    st.deciding = id; st.decideError = ""; both();
    try {
      const r = await api(`/api/v2/council/runs/${encodeURIComponent(id)}/decision`, { choice, ...(seat ? { seat } : {}), picks: st.picks[id] || {} });
      if (r?.run) { if (st.fetching.has(id)) st.again.add(id); st.full.set(id, r.run); const i = st.runs.findIndex((x) => x.id === id); if (i >= 0) st.runs[i] = { ...st.runs[i], status: r.run.status }; }
      toast(choice === "reject" ? "Answer rejected" : "Your decision is saved", { ms: 2000 });
    } catch (e) { st.decideError = `Not saved: ${e.message}`; }
    st.deciding = null; if (s === st) both();
  }
  async function stop() { try { await api("/api/v2/council/cancel", { projectId: sync().pid }); toast("Stopping the council", { ms: 2000 }); } catch (e) { toast(e.message, { error: true }); } }
  /** Clicks that work the same in the tab and in the chat. */
  function runClick(e) {
    const c = e.target.closest("[data-council-choice]"); if (c) { decide(c.dataset.run, c.dataset.councilChoice, c.dataset.seat); return true; }
    if (e.target.closest("[data-council-stop]")) { stop(); return true; }
    const more = e.target.closest("[data-council-refetch]"); if (more) { sync().missed.delete(more.dataset.councilRefetch); both(); void fetchRun(more.dataset.councilRefetch); return true; }
    const brief = e.target.closest("[data-council-brief]");
    if (brief) { const text = rowOf(sync(), brief.dataset.councilBrief)?.result?.outcome?.brief; if (text) useBrief(text); return true; }
    if (sheets.onClick(e)) return true;
    return false;
  }
  function pickInput(e) {
    const p = e.target.closest?.("[data-council-pick]"); if (!p) return false;
    (sync().picks[p.dataset.run] ||= {})[p.dataset.councilPick] = Number(p.value); both(); return true;
  }
  /** The newest council of this chat, while it runs, waits for a decision, or just ended. */
  function chatRun(threadId) {
    const st = sync(); if (!st.loaded) { void load(); return null; }
    const row = st.runs.find((r) => r.threadId === threadId); if (!row || st.hidden.has(row.id)) return null;
    const run = rowOf(st, row.id); if (run.status === "needs_user_decision" && (!run.result || run.light)) { if (!st.missed.has(row.id)) void fetchRun(row.id); if (!run.result) return null; }
    return run.status === "running" || run.status === "needs_user_decision" || (st.here.has(row.id) && run.result) ? run : null;
  }
  return {
    html: () => { const st = sync(); return councilViewHtml({ runs: st.runs, run: rowOf(st, st.sel), topic: st.topic, stage: st.stage, files: st.files, pictures: st.pictures, release: st.release, bugs: st.bugs, ...pics, quote: pane.html(), currentHash: getCurrentHash(), hasProject: Boolean(st.pid), loading: st.loading || !st.loaded, error: st.error, picks: st.picks[st.sel], busy: st.deciding === st.sel && st.sel !== null, missed: st.missed.has(st.sel), decideError: st.decideError }); },
    load, apply, openRun,
    onInput(e) {
      const st = sync();
      if (e.target.matches?.("[data-council-topic]")) { st.topic = e.target.value; return true; }
      for (const k of ["files", "pictures", "release", "bugs"]) if (e.target.matches?.(`[data-council-${k}]`)) { st[k] = e.target.value; return true; }
      return pickInput(e) || pane.onInput(e);
    },
    onSubmit(e) {
      if (!e.target.matches?.("[data-council-form]")) return false;
      e.preventDefault(); const st = sync(); const topic = st.topic.trim();
      if (!topic) { toast("Write what the council should look at first", { ms: 2200 }); return true; }
      pane.ask({ projectId: st.pid, threadId: getThreadId() || undefined, topic, stage: st.stage, source: "manual", ...stageInput(st.stage, st) });
      return true;
    },
    onClick(e) {
      const st = sync();
      const open = e.target.closest("[data-council-open]"); if (open) { openRun(open.dataset.councilOpen); return true; }
      const stage = e.target.closest("[data-council-stage]"); if (stage) { st.stage = stage.dataset.councilStage; pane.close(); rerender(); return true; }
      if (pane.onClick(e) || runClick(e)) return true;
      if (e.target.closest("[data-council-reload]")) { load(true); return true; }
      return false;
    },
    // ---- the chat
    /** "Ask a council" in the chat box menu: the start card for this text, in this chat. */
    ask(topic, threadId) {
      const st = sync(); const files = filesInText(topic); const over = files.slice(MAX_COUNCIL_FILES);
      if (over.length) toast(`This message names ${files.length} files. A council reads at most ${MAX_COUNCIL_FILES}, so it will not see ${over.slice(0, 3).join(", ")}${over.length > 3 ? ` and ${over.length - 3} more` : ""}`, { error: true, ms: 9000 });
      return chat.ask({ projectId: st.pid, threadId: threadId || undefined, topic, stage: "planning", source: "chat", files: files.slice(0, MAX_COUNCIL_FILES) });
    },
    /** "Ask a Council" on a stuck card: its start card, in the chat the card belongs to. */
    askStuck(input) { sync(); return chat.ask({ ...input }); },
    chatCards(threadId) {
      if (!threadId || !getProjectId()) return [];
      const run = chatRun(threadId); const st = sync(); const wrap = (html) => `<div class="msg hs-card-row" data-council-chat>${html}</div>`;
      const out = run ? [wrap(`<section class="hs-card cn-card" aria-label="Council result"><div class="hs-card-b">${councilRunHtml(run, { currentHash: null, picks: st.picks[run.id], busy: st.deciding === run.id, missed: st.missed.has(run.id), error: st.decideError, ...pics })}</div>${run.status === "running" || run.status === "needs_user_decision" ? "" : `<footer><button type="button" class="btn sm" data-council-hide="${esc(run.id)}">Close</button></footer>`}</section>`)] : [];
      if (chat.state && (chat.state.input.threadId || null) === threadId) out.push(wrap(chat.html()));
      return out;
    },
    onChatClick(e) {
      const answers = e.target.closest("[data-council-open]"); if (answers) { openRun(answers.dataset.councilOpen); toast("Open Studio, Council to read these answers", { ms: 2500 }); return true; }
      const h = e.target.closest("[data-council-hide]"); if (h) { sync().hidden.add(h.dataset.councilHide); onChatChange(); return true; }
      return chat.onClick(e) || runClick(e);
    },
    onChatInput: (e) => pickInput(e) || chat.onInput(e),
  };
}
