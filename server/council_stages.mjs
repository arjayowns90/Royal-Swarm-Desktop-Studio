// v2.14.0: the extra council stages. Pure: what each stage asks for, who can sit in it, and what comes out of it for the user.
// A stage only ever proposes. Nothing in here starts work or changes a file (HST-21, WRK-29).
export const PICTURE_STAGES = Object.freeze(["look_and_design", "live_test"]);
/** CLIs that can open a picture file with their own reading tool while they are read-only. */
const PICTURE_RUNNERS = Object.freeze(["claude", "codex", "agy"]);
export const NO_PICTURES = "PICTURES_NOT_READABLE";
/** The longest brief a stuck card takes. A longer one is refused in words, never cut (studio.saveStuckBrief). */
export const COUNCIL_BRIEF_MAX = 40_000;

export const EXTRA_STAGE_BRIEF = Object.freeze({
  stuck_bug: "STAGE: STUCK BUG. Several tries at this problem failed. The evidence holds the task, the failed tries with their errors and last tools, and what was changed. Find out why they failed. Then write a NEW brief for the next worker: the most likely real cause with file and line, a clearly different approach, the exact steps, what must not be tried again, and how to prove that it works. You only write the brief. Nothing starts from it: the user decides.",
  look_and_design: `STAGE: LOOK AND DESIGN. No code is written yet. The evidence names the mockup pictures in your folder and holds the design brief. Open EVERY picture with your own file tool before you answer, and judge what you see: layout, hierarchy, readability, and how well it fits the brief. If you cannot open pictures, answer with the single word ${NO_PICTURES} and nothing else. Recommend exactly ONE choice. The final decision starts with one line of this form:\nRECOMMENDED: <one choice> | WHY: <the reasons>`,
  after_release: "STAGE: AFTER RELEASE. The evidence holds what a release changed and the bugs that were found since. Say which bugs slipped through and why nothing caught them. For each one propose ONE concrete check (a test or a guard) that would have failed before the release. You only propose: no file is changed until the user approves. The final decision has one line of this form for every bug:\nSLIPPED: <the bug> | EVIDENCE: <file, commit or fact> | CHECK: <the one check and what it looks at>",
  live_test: "STAGE: LIVE TEST. Judge the pictures and the measured notes of a hidden test copy.",
});
/** What Queen Bee's summary of a one-round council must hold, so its result can be read the same way. */
export const SUMMARY_ASK = Object.freeze({
  stuck_bug: "Write the summary as the new brief itself: likely cause, different approach, steps, what not to repeat, proof.",
  look_and_design: "Start with exactly one line \"RECOMMENDED: <one choice> | WHY: <the reasons>\".",
  after_release: "Give one line \"SLIPPED: <the bug> | EVIDENCE: <fact> | CHECK: <the one check>\" for every bug.",
});

/** Why this CLI cannot sit in a stage with pictures (null = it can). Shown on the card and in the run, never swallowed. */
export function pictureBlock(stage, provider) {
  if (!PICTURE_STAGES.includes(stage) || !provider || provider.readsPictures === true) return null;
  return provider.readsPictures !== false && PICTURE_RUNNERS.includes(provider.runner) ? null : "cannot read pictures in read-only mode";
}
/** A seat that says it saw nothing has no opinion about the pictures. */
export const sawNoPictures = (stage, text) => PICTURE_STAGES.includes(stage) && String(text || "").trim().slice(0, 200).includes(NO_PICTURES);

const LABELS = "RECOMMENDED|WHY|SLIPPED|EVIDENCE|CHECK";
/** v1.1.10: "**WHY:** x", "__WHY__: x" and "3. WHY : x" are all "WHY: x". */
const plainLabels = (line) => line.replace(/\*+/g, "").replace(new RegExp(`__(${LABELS})(\\s*:)?__`, "g"), "$1$2").replace(new RegExp(`\\b(${LABELS})\\s+:`, "g"), "$1:").replace(/^[\s>#-]*(?:\d{1,3}[.)]\s*)?[\s>#-]*/, "").trim();
/** A field ends where the next label starts, with or without a "|" in between. */
const NEXT_FIELD = new RegExp(`\\|\\s*[A-Z]+:|\\b(?:${LABELS}):`);
function field(line, name) { // the start, the end, then the blanks: each one is a single look along the line
  const label = new RegExp(`\\b${name}:`).exec(line); if (!label) return "";
  const rest = line.slice(label.index + label[0].length); const end = rest.search(NEXT_FIELD);
  return (end < 0 ? rest : rest.slice(0, end)).trim().replace(/\|$/, "").trim();
}
const linesWith = (text, name) => String(text || "").split("\n").map(plainLabels).filter((l) => l.startsWith(`${name}:`));
/**
 * What the user can use: { kind, brief, autoStart: false, autoEdit: false, ... } or null for a stage without an outcome.
 * recommendation = { choice, why } of look_and_design. checks = [{ slipped, evidence, check }] of after_release.
 */
export function stageOutcome(stage, { finalText = "", tally = null } = {}) {
  const text = String(finalText || "").trim();
  const base = { brief: text, autoStart: false, autoEdit: false };
  if (stage === "stuck_bug") return { kind: "brief", ...base };
  if (stage === "look_and_design") {
    const found = linesWith(text, "RECOMMENDED").map((l) => ({ choice: field(l, "RECOMMENDED"), why: field(l, "WHY") })).filter((r) => r.choice);
    const distinct = new Set(found.map((r) => r.choice.toLowerCase()));
    const voted = !found.length && tally?.winner ? { choice: tally.winner, why: "" } : null;
    return { kind: "recommendation", ...base, recommendation: distinct.size === 1 ? found[0] : voted };
  }
  if (stage === "after_release") {
    const checks = linesWith(text, "SLIPPED").map((l) => ({ slipped: field(l, "SLIPPED"), evidence: field(l, "EVIDENCE"), check: field(l, "CHECK") })).filter((c) => c.slipped && c.check);
    return { kind: "checks", ...base, checks };
  }
  return null;
}
/** What is missing in the result, as open points for the user. */
export function stageGaps(stage, o) {
  const out = stageOutcome(stage, o);
  if (stage === "stuck_bug" && o.signed === false) return [{ kind: "not_signed", text: "No model signed this brief: Queen Bee wrote it from the answers. Accept it to put it on the stuck card." }];
  if (stage === "look_and_design" && !out.recommendation) return [{ kind: "no_choice", text: "The council did not name one single recommended choice." }];
  if (stage === "after_release" && !out.checks.length) return [{ kind: "no_checks", text: "The council did not name a check for the bugs in a readable form. Read the answers below." }];
  return [];
}
