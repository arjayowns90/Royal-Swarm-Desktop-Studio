// v2.14.0 / v2.15.0: what the extra council stages add to the Council view: their fields in the form, and what comes out of them.
// Pure strings. A result is only ever shown or copied into the chat box: the user sends it (HST-21).
import { esc } from "./api.js";
import { arr } from "./shared_utils.js";
import { contactSheetHtml } from "./contact_sheet.js";

export const STAGE_NAMES = Object.freeze({ planning: "Planning", code_check: "Code check", stuck_bug: "Stuck bug", look_and_design: "Look and design", after_release: "After release", live_test: "Check and live test" });
/** The choices of the form. "Stuck bug" starts from its own card in the chat, because the failed tries belong to it. */
export const FORM_STAGES = Object.freeze([["planning", "Plan"], ["code_check", "Check code"], ["look_and_design", "Look and design"], ["live_test", "Check and live test"], ["after_release", "After release"]]);
const ASK = {
  planning: ["What should the council decide?", "e.g. Which save format fits this game?"], code_check: ["What should it look for?", "e.g. Is this change safe to ship?"],
  look_and_design: ["What is the design for?", "e.g. Which of these start pages is clearest for a new player?"], live_test: ["What should be tested?", "e.g. Does the settings page work at every size?"],
  after_release: ["What do you want to learn?", "e.g. Which checks would have caught these bugs?"],
};
const linesOf = (s) => String(s || "").split("\n").map((x) => x.trim()).filter(Boolean);

export const stageAsk = (stage) => ASK[stage] || ASK.planning;
/** The fields below the question. f: { files, pictures, release, bugs }. */
export function stageFieldsHtml(stage, f = {}) {
  const area = (id, name, label, rows, hint, max = 8000) => `<label for="hsCouncil${id}">${label}</label><textarea id="hsCouncil${id}" data-keep="council-${name}" data-council-${name} rows="${rows}" maxlength="${max}" placeholder="${esc(hint)}">${esc(f[name] || "")}</textarea>`;
  const files = area("Files", "files", "Files to read (optional, one per line)", 2, "docs/plan.md");
  if (stage === "code_check") return `<small class="muted">It reads every change since the last commit.</small>`;
  if (stage === "look_and_design") return `${area("Pictures", "pictures", "Mockup pictures (one per line)", 3, "mockups/start_a.png")}${files}<small class="muted">Models that cannot open pictures sit out, and the card says so.</small>`;
  if (stage === "live_test") return `<small class="muted">It freezes your last commit. The code check and a hidden test copy both use exactly that commit.</small>`;
  if (stage === "after_release") return `<label for="hsCouncilRelease">Release (tag or commit, empty = the newest tag)</label><input id="hsCouncilRelease" type="text" data-keep="council-release" data-council-release maxlength="200" placeholder="v1.4.0" value="${esc(f.release || "")}">${area("Bugs", "bugs", "Bugs found since (one per line)", 3, "Save button does nothing after a restart", 20000)}`;
  return files;
}
/** What the form sends for its stage. */
export function stageInput(stage, f = {}) {
  if (stage === "planning") return { files: linesOf(f.files) };
  if (stage === "look_and_design") return { files: linesOf(f.files), pictures: linesOf(f.pictures), contextText: String(f.topic || "") };
  if (stage === "after_release") return { release: String(f.release || "").trim(), bugs: String(f.bugs || "").trim() };
  return {};
}

/** The result of a stage: the one choice, the proposed checks or the new brief. */
export function stageOutcomeHtml(run) {
  const o = run?.result?.outcome; if (!o || run.status === "running") return "";
  const settled = ["done", "accepted"].includes(run.status);
  const use = settled && o.brief ? `<div class="cn-acts"><button type="button" class="btn sm" data-council-brief="${esc(run.id)}" data-keep="cn-brief-${esc(run.id)}">Put in chat box</button><small class="muted">Nothing starts until you send it.</small></div>` : "";
  if (o.kind === "recommendation") return `<section class="hs-csec cn-outcome" data-council-outcome="recommendation"><h4>Recommended choice</h4>${o.recommendation ? `<p><b data-council-recommendation>${esc(o.recommendation.choice)}</b></p>${o.recommendation.why ? `<div class="hs-ctext">${esc(o.recommendation.why)}</div>` : ""}` : `<p class="muted">The council named no single choice.</p>`}${use}</section>`;
  if (o.kind === "checks") return `<section class="hs-csec cn-outcome" data-council-outcome="checks"><h4>Proposed checks</h4>${arr(o.checks).length ? `<ol class="cn-checks">${o.checks.map((c) => `<li><b>${esc(c.slipped)}</b><span>Proof: ${esc(c.evidence || "none given")}</span><span>Check: ${esc(c.check)}</span></li>`).join("")}</ol>` : `<p class="muted">No check was named in a readable form.</p>`}<p class="muted">These are proposals. No file was changed.</p>${use}</section>`;
  const stuck = run.result.stage === "stuck_bug";
  return `<section class="hs-csec cn-outcome" data-council-outcome="brief"><h4>${stuck ? "New brief" : "Brief for the fix"}</h4><p class="muted">${stuck ? (settled ? "It is on the stuck card now. Try a Different Approach uses it. Nothing has started." : "Accept the answer to put it on the stuck card. Nothing has started.") : "Nothing has started."}</p>${stuck ? "" : `<div class="hs-ctext">${esc(o.brief || "")}</div>`}${use}</section>`;
}

const CHECKER = { running: ["run", "Working"], done: ["ok", "Done"], failed: ["bad", "Failed"], cancelled: ["off", "Stopped"], interrupted: ["off", "Interrupted"] };
const FOUND = { confirmed: ["bad", "Confirmed"], open: ["warn", "Not confirmed"], fixed: ["ok", "Fixed"], fixed_unchecked: ["warn", "Changed, not checked again"], not_real: ["off", "Not a real problem"] };
/** A "Check and live test" run: the frozen commit, every checker on it, one list of problems, and the pictures. */
export function qaRunHtml(run, { sheetView = () => ({}), pictureUrl = () => "" } = {}) {
  const qa = run?.result?.qa; if (!qa) return "";
  const short = (h) => esc(String(h || "").slice(0, 10));
  const rounds = arr(qa.rounds).map((r) => `<h5>${r.no > 1 ? "Second run, only what failed" : "First run"} on commit <code>${short(r.hash)}</code></h5><ul class="cn-checkers">${arr(r.checkers).map((c) => { const [cls, label] = CHECKER[c.status] || ["", c.status]; return `<li data-qa-checker="${esc(c.id)}" data-qa-hash="${esc(c.hash)}"><span class="hs-chip ${cls}">${label}</span> <b>${esc(c.label)}</b> <code>${short(c.hash)}</code>${c.status === "done" ? ` · ${Number(c.findings) || 0} found` : ""}${arr(c.missing).length ? ` · no list from ${esc(c.missing.join(", "))}` : ""}${c.error ? ` <span class="hs-bad">${esc(c.error)}</span>` : ""}${c.runId ? ` <button type="button" class="btn sm" data-council-open="${esc(c.runId)}">Answers</button>` : ""}</li>`; }).join("")}</ul>`).join("");
  const found = arr(qa.findings);
  const list = found.length ? `<ol class="cn-found">${found.map((f) => { const [cls, label] = FOUND[f.status] || ["", f.status]; return `<li data-qa-finding="${esc(f.status)}"><span class="hs-chip ${cls}">${label}</span> <b>${esc(f.title)}</b>${f.file ? ` <code>${esc(f.file)}${f.line ? `:${Number(f.line)}` : ""}</code>` : ""}<small>${esc(arr(f.lanes).map((l) => (l === "live_test" ? "Live test" : "Code check")).join(" and "))}${f.measured ? ", measured" : arr(f.seats).length ? `, ${f.seats.length} ${f.seats.length === 1 ? "model" : "models"}` : ""}${f.verdict ? `: ${esc(f.verdict)}` : ""}</small></li>`; }).join("")}</ol>` : `<p class="muted">${run.status === "running" ? "No problem so far." : "No problem was found."}</p>`;
  const fix = qa.fix ? `<p class="muted" data-qa-fix="${esc(qa.fix.status)}">Fix pass: ${qa.fix.status === "running" ? "working" : qa.fix.status === "done" ? `done, now on commit ${short(qa.fix.to)}` : ["cancelled", "interrupted"].includes(qa.fix.status) ? "stopped before it was finished" : `did not work (${esc(qa.fix.reason || "")})`}</p>` : "";
  const live = arr(qa.live).map((l) => { const key = `${run.id}-${l.round}`;
    const said = [l.notes, ...arr(l.judges)].filter(Boolean);
    return contactSheetHtml(l, { key, view: sheetView(key), urlOf: (which) => pictureUrl(run.id, l.round, which) })
      + (arr(l.problems).length ? `<details class="hs-transcript"><summary>Not tested (${l.problems.length})</summary><ul>${l.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul></details>` : "")
      + (said.length ? `<details class="hs-transcript"><summary>Notes of the live test</summary>${said.map((s) => `<div class="hs-out"><b>${esc(s.label)}</b>${s.error ? ` <small class="hs-bad">${esc(s.error)}</small>` : ""}${s.text ? `<pre>${esc(s.text)}</pre>` : ""}</div>`).join("")}</details>` : ""); }).join("");
  return `<section class="hs-csec" data-qa="${esc(qa.status)}"><h4>One commit for everybody: <code data-qa-frozen="${esc(qa.hash)}">${short(qa.hash)}</code></h4>${qa.uncommitted ? `<p class="hs-warn">${Number(qa.uncommitted)} unsaved ${qa.uncommitted === 1 ? "file was" : "files were"} not part of this check.</p>` : ""}${rounds}${fix}<h4>Problems</h4>${list}</section>${live}`;
}
