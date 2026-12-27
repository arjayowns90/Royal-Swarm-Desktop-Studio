// v2.12.0 Studio cards: leave-alone warning, Blind Review result, its switch in Studio Setup, and the one-use stuck card.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { blindReviewHtml, fencedHtml, jobReviewCardHtml } from "../web/hill_card.js";
import { studioSetupHtml } from "../web/studio_setup.js";

const XSS = `<img src=x onerror=1>`;
const job = (o = {}) => ({ id: "j1", workspace: "isolated_worktrees", waxSeal: { status: "passed", summary: "2 checks" }, ...o });

describe("v2.12.0 finished-job card", () => {
  test("a job without the new facts looks exactly like before", () => {
    const html = jobReviewCardHtml({ job: job() }); assert.doesNotMatch(html, /leave alone|Blind Review/); assert.equal(fencedHtml(job()), ""); assert.equal(blindReviewHtml(undefined), "");
  });
  test("files that should stay alone are a warning that says nothing was put back, names escaped", () => {
    const html = jobReviewCardHtml({ job: job({ fencedChanges: ["src/a.gd", XSS], fencedCount: 9 }) });
    assert.match(html, /9 files a Lead asked to leave alone/); assert.match(html, /by a bee or by you\. Nothing was put back/); assert.match(html, /\+7 more/); assert.ok(!html.includes(XSS));
  });
  test("Blind Review: only a complete clean review reads as passed", () => {
    assert.match(blindReviewHtml({ status: "passed", summary: "ok" }), /class="hs-blind ok"><b>Blind Review passed/);
    for (const [status, re] of [["findings", /found problems/], ["partly_reviewed", /only partly reviewed/], ["not_reviewed", /not reviewed/], ["surprise", /not reviewed/]]) { const h = blindReviewHtml({ status, summary: "why" }); assert.match(h, re); assert.doesNotMatch(h, /passed|hs-blind ok/); }
    const html = jobReviewCardHtml({ job: job({ blindReview: { status: "findings", summary: XSS, findings: [{ file: "a.js", problem: XSS, confirmed: true }, { file: null, problem: "maybe", confirmed: false }], findingsCount: 4, binaryCount: 1 } }) });
    assert.ok(!html.includes(XSS)); assert.match(html, /<code>a\.js<\/code>/); assert.equal((html.match(/could not be confirmed/g) || []).length, 1); assert.match(html, /\+2 more/); assert.match(html, /1 binary file was not reviewed/);
  });
});

describe("v2.12.0 stuck card on the keyboard", () => {
  // the real bindChoiceDock() of the app, with a small dock instead of a browser
  const app = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const code = ["runChoiceAction", "bindChoiceDock"].map((n) => { const at = app.indexOf(`\nfunction ${n}(`); assert.ok(at > 0, n); return app.slice(at, app.indexOf("\n}\n", at) + 3); }).join("\n");
  function dock({ action = true, draft = {} } = {}) {
    const on = {}; const log = []; const options = ["Investigate", "Retry", "Leave"]; const d = { step: 0, collapsed: false, submitting: false, answers: [{ selected: [], other: "" }], ...draft };
    const msg = { id: "m1", meta: { questions: { items: [{ options }], ...(action ? { action: { kind: "studio_stuck" } } : {}) } } }; const el = { addEventListener: (k, f) => { on[k] = f; }, querySelector: () => null };
    const deps = { shownChoice: () => ({ msg, isReopen: false }), getChoiceDraft: () => d, submitChoiceCard: (...a) => log.push(["submit", a[1], a[2], d.answers[0].selected[0]]), toggleChoiceOption: (a, b, i) => log.push(["toggle", i]), advanceOrSubmitChoice: () => log.push(["advance"]) };
    new Function("dockEl", "tid", ...Object.keys(deps), `${code}\nbindChoiceDock(dockEl, () => tid);`)(el, "t1", ...Object.values(deps));
    const target = (cls, index) => ({ dataset: { choiceIndex: String(index) }, matches: (s) => s === cls, closest(s) { return s === cls || (s === "[data-choice-opt]" && cls === ".choice-opt") ? this : null; } });
    const key = (k, t = target(".choice-panel"), o = {}) => { let stopped = false; on.keydown({ key: k, target: t, preventDefault() { stopped = true; }, stopPropagation() {}, ...o }); return stopped; };
    return { log, d, key, target, click: (i) => on.click({ target: target(".choice-opt", i), preventDefault() {}, stopPropagation() {} }) };
  }
  test("1 to 3, Enter on a focused button and a click each run that button at once", () => {
    for (const i of [0, 1, 2]) for (const go of [(h) => h.key(String(i + 1)), (h) => h.key("Enter", h.target(".choice-opt", i)), (h) => h.click(i)]) { const h = dock(); go(h); assert.deepEqual(h.log, [["submit", "t1", "m1", ["Investigate", "Retry", "Leave"][i]]]); }
  });
  test("other keys, a held key, shortcuts and a card that is being sent start nothing", () => {
    const h = dock(); for (const [k, o] of [["4"], ["9"], ["0"], ["x"], ["2", { repeat: true }], ["2", { ctrlKey: true }], ["1", { altKey: true }], ["1", { isComposing: true }]]) h.key(k, undefined, o); assert.deepEqual(h.log, []);
    for (const draft of [{ submitting: true }, { collapsed: true }]) { const s = dock({ draft }); s.key("1"); s.key("Enter", s.target(".choice-opt", 1)); assert.deepEqual(s.log, []); }
  });
  test("an ordinary question still only marks the option", () => {
    const h = dock({ action: false }); h.key("2"); h.key("Enter", h.target(".choice-opt", 1)); h.click(0); assert.deepEqual(h.log, [["toggle", 1], ["advance"], ["toggle", 0]]);
  });
});

describe("v2.12.0 Studio Setup switch", () => {
  const page = (studio) => studioSetupHtml({ project: { id: "p" }, studio: { enabled: true, ...studio }, departments: [], ui: {} });
  test("Blind Review is off until the user turns it on, and says where it works and what it costs", () => {
    assert.match(page({}), /Isolated workspace only\. Uses up to 2 more AI runs[^]*?data-cfg="blindReview">/); assert.match(page({ blindReview: true }), /data-cfg="blindReview" checked>/);
  });
});
