/**
 * v1.2.31 chat-triggered protocol switch.
 *
 * END NOW / WIND DOWN stop new work. Autonomous paths (scheduler, quota auto-resume, work timers, permission retries,
 * Queen auto-rework) must never lift them. But when the USER explicitly tells Queen Bee in chat to start ("switch to
 * normal and start", "go ahead and run those", "kick it off", "full tilt"), or confirms a choice card / plan approval
 * to run work, Royal-Swarm switches the protocol for them instead of making them hunt for the top-right buttons.
 *
 * detectChatStartIntent() is deliberately conservative: questions ("should we start?"), negations ("don't start yet"),
 * deferrals ("start it tomorrow") and conditionals ("run them if the tests pass") never trigger a switch.
 *
 * v1.2.34: detectProtocolChange() covers the other direction too: while work is already allowed, only an explicit request
 * that NAMES a protocol ("switch to full tilt", "normal mode", "wind down", "end now") changes it. It is stricter than
 * the start detector, because in Normal / Full Tilt most messages merely mention those words ("the full tilt button is
 * broken", "set the font weight to normal").
 */

/** Protocols that block new work. */
export const STOPPED_PROTOCOLS = Object.freeze(["end_now", "wind_down"]);
/** Protocols that run work. */
export const RUNNING_PROTOCOLS = Object.freeze(["normal", "full_tilt"]);
export const PROTOCOL_LABELS = Object.freeze({ full_tilt: "Full Tilt", normal: "Normal", wind_down: "Wind Down", end_now: "End Now" });

const FT = String.raw`full[\s-]?tilt`;
const OBJ = String.raw`(?:it|them|those|these|that|this|everything|the\s+(?:bees?|work|wave|plan|build|tasks?|workers?|jobs?|fixes?|tests?))`;

const START_RES = [
  new RegExp(String.raw`\bstart(?:\s+${OBJ}|\s+(?:working|work|now|again|back\s+up|up\s+again))\b`, "i"),
  new RegExp(String.raw`\b(?:get|getting)\s+(?:started|going|to\s+work)\b`, "i"),
  /\bgo\s+ahead\b/i,
  /\bproceed\b/i,
  new RegExp(String.raw`\bkick\s+(?:${OBJ}\s+)?off\b`, "i"),
  new RegExp(String.raw`\bresume(?:\s+(?:work|working|now|${OBJ}))\b`, "i"),
  new RegExp(String.raw`\b(?:run|launch|dispatch|fire\s+off)\s+${OBJ}\b`, "i"),
  /\b(?:carry|keep)\s+(?:on|going)\b/i,
  /\blet'?s\s+(?:go|do\s+(?:it|this)|start|begin|roll|get\s+going)\b/i,
  new RegExp(String.raw`\b(?:switch|go|set|change|put|flip|turn|move)\s+(?:it\s+|things\s+|(?:the\s+)?protocol\s+)?(?:back\s+)?(?:to|on|into)\s+(?:normal|${FT})\b`, "i"),
  new RegExp(String.raw`\b(?:normal|${FT})\s+(?:mode|protocol)\b`, "i"),
  new RegExp(String.raw`\bgo(?:ing)?\s+${FT}\b`, "i"),
  /\b(?:turn\s+off|cancel|exit|leave|lift|clear|undo)\s+(?:the\s+)?(?:end[\s-]?now|wind[\s-]?down)\b/i,
];
/** A message that is nothing but a protocol word ("Full tilt!", "normal mode", "resume", "go"). */
const BARE_RE = new RegExp(String.raw`^\s*(?:(?:ok(?:ay)?|yes|alright|right)[\s,]+)?(?:go\s+)?(?:${FT}|normal|resume|start|go)(?:\s+(?:mode|protocol|now|please))*\s*[.!]*\s*$`, "i");
const NEGATION_RE = /\b(?:don'?t|do\s+not|doesn'?t|didn'?t|not|never|no\s+need|hold\s+off|wait|stop|pause|halt|without|can'?t|cannot|won'?t|shouldn'?t|wouldn'?t|before|instead\s+of|rather\s+than)\b/i;
const DEFERRAL_RE = /\b(?:later|tomorrow|tonight|next\s+(?:week|time|turn)|until|unless|once|if|after\s+(?:i|we|you|the)|when\s+(?:i|we|the))\b/i;
/** A clause that is a real question (asking for advice / info), not a polite request like "can you start it?". */
const QUESTION_HEAD_RE = /^\s*(?:what|why|how|when|where|who|which|whose|does|did|do|is|are|was|were|should|shall|would|has|have|had|am|may|might|must|will\s+(?:it|that|this|they))\b/i;

/** Strip text the user did not type as an instruction: fenced code, inline code, quoted lines and URLs. */
function cleanUserText(text) {
  return String(text || "")
    .replace(/[‘’]/g, "'")
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/^[^\S\r\n\u2028\u2029]*>.*$/gm, " ") // v1.1.11: spaces of this line only: many empty lines took minutes
    .replace(/\bhttps?:\/\/\S+/gi, " ")
    .slice(0, 4000);
}

// ==== v1.1.10: a message ABOUT the app is no order to it ("the Proceed button is broken", "open it and set it to normal") ====
/** Words in quotes are talked about. A mark stays where they stood, so the words around them never join. */
const dropQuotes = (s) => s.replace(/(^|\s)(["“])(?!\s)[^"“”\n]*["”]/g, " \u0000 ").replace(/(^|\s)'(?!\s)[^'\n]*'(?=$|[\s.,;:!?)])/g, " \u0000 ");
/** The steps of a bug report: a list up to the next blank line, or the one sentence that starts with "to reproduce". */
const dropRepro = (s) => s
  .replace(/\b(?:steps\s+to\s+repro(?:duce)?|repro(?:duction)?(?:\s+steps)?)\s*:[\s\S]*?(?=\n[^\S\n]*\n|$)/gi, " ")
  .replace(/(^|[.!?\n])[^\S\n]*(?:steps\s+|how\s+)?to\s+repro(?:duce)?\b[^.!?\n]*/gi, "$1 ");
/** The words are the name of something on a screen: "the Proceed button". "Go ahead label them" is still an order. */
const UI_NAME = String.raw`["'”)]*\s*(?:(?:mode|protocol)\s+)?(?:button|btn|toggle|label|pill|icon|checkbox|tooltip|caption|screen|dialog|popup|hotkey|shortcut)s?\b(?!\s+(?:it|them|the|this|that|these|those|all|every)\b)`;
const UI_NAME_RE = new RegExp(`^${UI_NAME}`, "i");
const UI_MODE_RE = new RegExp(String.raw`\b(?:normal|${FT})${UI_NAME}`, "gi");
/** ... or what the rest of the clause is about: "normal mode is broken", "keep going is what the label says". */
const ABOUT_AFTER_RE = /^\s*(?:is|are|was|were|looks?|seems?|isn'?t|doesn'?t|does\s+not|does\s+nothing)\b(?:\s+(?:still|just|now|always|also|really|so|too|completely|totally))*(?:\s+(?:broken|wrong|missing|gone|stuck|slow|buggy|dead|disabled|hidden|cut\s+off|gr[ae]yed)\b|\s+(?:what|how)\s+(?:it|the|this|that)\b|\s+(?:work|do|respond|show|fire|react|start)\b|\s*$)/i;
/** What stands right in front of the words when somebody describes: "it says ...", "crashes on ...", "I click ...", "the bees keep going". */
const ABOUT_BEFORE_RES = [
  /\b(?:says|reads|shows|displays|prints|called|named|label+ed|titled|(?:should|must|to|will|would|does|doesn'?t)\s+(?:say|read|show|display))\s+$/i,
  /\b(?:it|they|he|she|label|button|log|page|screen|message)\s+said\s+$/i,
  /(?<!\b(?:come|go|hold|carry|move|right|later|and\s+so)\s)\bon\s+$/i,
  /\b(?:during|upon|of|at)\s+$/i,
  /(?<!\b(?:have|has|got|get|give|giving|given|gave|is|are|here'?s|that'?s|there'?s)\s(?:you\s|me\s|it\s|them\s|queen\s)?)\b(?:the|an?|its)\s+$/i,
  /\b(?:click|clicks|clicked|clicking|press|presses|pressed|pressing|tap|taps|tapped|tapping|hover|hovering|hovered)\s+(?:(?:on|over|the)\s+)*$/i,
  /\bi\s+(?:(?:just|still|always|also|then|only)\s+)?$/i,
  /(?:^|\b(?:and|but|that|because|where|so|does|did|since|then)\s+)(?:it|they|he|she)\s+(?:(?:just|still|always|also|only)\s+)?$/i,
];
/** "The bees keep going" describes, "let the bees keep going" is an order. */
const SUBJECT_RE = /\b(?:bees?|workers?|agents?|animation|spinner|loader|app|page|screen|sound|music|video|timer|process|script|server|loop)\s+(?:(?:just|still|always|also|only)\s+)?$/i;
const TOLD_RE = /\b(?:let|make(?:\s+sure)?|have|get|tell|ask|want|need|help)\s+(?:that\s+)?(?:(?:the|my|your|our|all|these|those|every|other|\d+|two|three)\s+)*[\w-]+\s+(?:(?:just|still|always|also|only)\s+)?$/i;
const WHY_RE = /^\s*(?:(?:ok(?:ay)?|so|but|and|hey)\s+)*(?:why|how(?:\s+come)?|what|where)\s+(?:do|does|did|is|are|was|were|can|could)\s+(?:i|it|they|the|he|she|this|these|that|those|my)\b/i;
/** Is the match in this clause only talked about? */
function onlyMentioned(clause, m) {
  const before = clause.slice(0, m.index); const after = clause.slice(m.index + m[0].length);
  return UI_NAME_RE.test(after) || ABOUT_AFTER_RE.test(after) || WHY_RE.test(clause)
    || ABOUT_BEFORE_RES.some((re) => re.test(before)) || (SUBJECT_RE.test(before) && !TOLD_RE.test(before));
}

/** Split into clauses, keeping each clause's ending punctuation so questions can be told apart. */
function clauses(text) {
  const out = [];
  for (const m of text.matchAll(/[^.!?;,\n]+(?:[.!?;,\n]+|$)/g)) {
    for (const part of m[0].split(/\s+(?:but|however)\s+/i)) if (part.trim()) out.push(part.trim());
  }
  return out;
}

function isQuestionClause(c) {
  return /\?\s*$/.test(c) && QUESTION_HEAD_RE.test(c);
}

/** First start-trigger match inside an un-negated, non-deferred, non-question clause (or null). */
function triggerIn(clause) {
  if (isQuestionClause(clause)) return null;
  let best = null;
  for (const re of START_RES) {
    const m = re.exec(clause);
    if (m && (!best || m.index < best.index)) best = m;
  }
  if (!best) return null;
  const before = clause.slice(0, best.index);
  if (NEGATION_RE.test(before) || DEFERRAL_RE.test(clause) || onlyMentioned(clause, best)) return null;
  return best;
}

/**
 * Does this user-typed chat message explicitly tell Queen Bee to start / resume work?
 * Returns null when not, else { protocol, phrase }: protocol is "full_tilt" (they said full tilt), "normal" (they said
 * normal) or null (use the last running protocol, else Normal).
 */
export function detectChatStartIntent(text) {
  const clean = dropRepro(dropQuotes(cleanUserText(text)));
  if (!clean.trim()) return null;
  const wantsMode = (s) => {
    if (new RegExp(FT, "i").test(s)) return "full_tilt";
    if (/\bnormal\b/i.test(s)) return "normal";
    return null;
  };
  if (BARE_RE.test(clean)) return { protocol: wantsMode(clean), phrase: clean.trim().slice(0, 60) };
  let hit = null; let protocol = null;
  for (const c of clauses(clean)) {
    const m = triggerIn(c);
    if (!m) continue;
    hit = hit || m[0];
    protocol = protocol || wantsMode(c.replace(UI_MODE_RE, " "));
  }
  if (!hit) return null;
  // "switch to full tilt. then run them" - a mode named in another un-negated, non-question clause still counts
  if (!protocol) {
    for (const c of clauses(clean)) {
      if (isQuestionClause(c) || NEGATION_RE.test(c) || DEFERRAL_RE.test(c)) continue;
      protocol = wantsMode(c.replace(UI_MODE_RE, " "));
      if (protocol) break;
    }
  }
  return { protocol, phrase: hit.trim().slice(0, 60) };
}

const YES_RE = /^\s*(?:\(recommended\)\s*)?(?:yes|yep|yeah|sure|ok(?:ay)?|approve[ds]?|confirm(?:ed)?|do\s+it|go(?:\s+for\s+it)?|ship\s+it|sounds\s+good)\b/i;
const RUN_TOPIC_RE = /\b(?:start|run|dispatch|kick|launch|begin|proceed|go\s+ahead|resume|switch|bees?|work(?:ers?)?|build|wave|plan|fix(?:es)?)\b/i;

/**
 * A user's answer on a Queen Bee choice card: does it confirm running work? `items` are the card's questions,
 * `answers` the normalized answers ({ selected: [], other }). Returns the same shape as detectChatStartIntent, or
 * false (an explicit "no switch": the formatted answer text is never re-scanned).
 */
export function detectChoiceStartIntent(items, answers) {
  const list = Array.isArray(items) ? items : [];
  for (let i = 0; i < list.length; i++) {
    const a = Array.isArray(answers) ? answers[i] : null;
    const texts = [...(Array.isArray(a?.selected) ? a.selected : []), ...(a?.other ? [a.other] : [])].map((s) => String(s || ""));
    for (const ans of texts) {
      const direct = detectChatStartIntent(ans.replace(/^\s*\(recommended\)\s*/i, ""));
      if (direct) return direct;
      const q = String(list[i]?.question || "");
      if (YES_RE.test(ans) && !NEGATION_RE.test(ans) && RUN_TOPIC_RE.test(q) && !isQuestionClause(ans)) {
        const mode = new RegExp(FT, "i").test(ans) ? "full_tilt" : /\bnormal\b/i.test(ans) ? "normal" : null;
        return { protocol: mode, phrase: ans.trim().slice(0, 60) };
      }
    }
  }
  return false;
}

const WD = String.raw`wind(?:ing)?[\s-]?down`;
const EN = String.raw`end[\s-]?now`;
const MODE_ANY = `(?:${FT}|normal|${WD}|${EN})`;
/** What may come before a typed command: "ok, can you please ...", "let's ...", "I want you to ...". Anything else is prose. */
const LEAD = String.raw`(?:(?:ok(?:ay)?|yes|yep|yeah|sure|alright|right|please|pls|now|then|and|also|so|just|actually|hey|hi|queen(?:\s+bee)?|royal[-\s]?swarm|rsds|hivemind|hmd|go\s+ahead\s+and|let'?s|(?:can|could|would|will)\s+(?:you|we|u)|(?:i\s+want|i\s+need|i'?d\s+like|i\s+would\s+like)(?:\s+(?:you|us|it))?(?:\s+to)?|(?:you|we)\s+(?:can|should|need\s+to)|\(recommended\)|[-*•:–—])\s*)*`;
const TARGET = String.raw`(?:(?:it|this|that|them|those|these|us|things|everything|royal[-\s]?swarm|rsds|hivemind|hmd|(?:the\s+)?(?:protocol|mode|hive|bees|workers|swarm))\s+)?`;
/** The mode word must end the command or be followed by a connecting word, never by a noun ("full tilt button"). */
const TAIL = String.raw`(?=\s*(?:$|[.!?;,)\-–—]|(?:mode|protocol)\b(?!\s+(?:button|toggle|card|label|option|pill|icon|setting|text|colou?r|is|was|does|looks))|(?:now|please|pls|and|then|so|for|while|again|instead|right|asap|immediately|alongside|with|to|on|in|from|here|today|bro|thanks)\b))`;
const CHANGE_RES = [
  // "switch (it) (back) to full tilt", "put it in full tilt", "change the protocol to wind down"
  new RegExp(String.raw`\b(?:switch|swap|go|move|flip|put|set|change|turn|bring|get)\s+${TARGET}(?:from\s+${MODE_ANY}\s+)?(?:back\s+|over\s+)?(?:to|into|in|on|onto)\s+(?:the\s+)?(${MODE_ANY})${TAIL}`, "i"),
  // "go full tilt", "enable full tilt", "use normal mode", "activate wind down", "back to normal"
  new RegExp(String.raw`\b(?:go|going|engage|enable|activate|use|hit|press|trigger|turn\s+on)\s+(?:the\s+)?(${FT}|${WD}|${EN}|normal(?=\s+(?:mode|protocol)\b))${TAIL}`, "i"),
  new RegExp(String.raw`\b(?:run|start|do|launch|dispatch|build)\s+(?:it|this|that|them|those|these|everything|all(?:\s+of\s+(?:it|them))?|the\s+\w+)\s+(?:in|at|on)\s+(${FT}|normal(?=\s+(?:mode|protocol)\b))${TAIL}`, "i"),
  /\bback\s+to\s+(normal)(?=\s*(?:$|[.!,;]|(?:mode|protocol|please|now)\b))/i,
];
/** A clause that is nothing but the mode: "full tilt", "normal mode please", "wind down now", "end now!". */
const CHANGE_BARE_RE = new RegExp(String.raw`^(${FT}|${WD}|${EN}|normal(?=\s+(?:mode|protocol)\b))(?:\s+(?:mode|protocol|now|then|please|pls))*\s*[.!,;]*$`, "i");
const CHANGE_DEFERRAL_RE = /\b(?:after|when(?:ever)?|soon|eventually|at\s+(?:\d|noon|midnight)|in\s+(?:\d+|an?|a\s+few)\s+(?:min|hour|sec|day)\w*)\b/i;
const CHANGE_NEGATION_RE = /\b(?:stay|keep|remain|no|nope|failed|fails|instead\s+of|avoid|isn'?t|wasn'?t)\b/i;
const LEAD_ONLY_RE = new RegExp(`^\\s*${LEAD}$`, "i");
const LEAD_STRIP_RE = new RegExp(`^\\s*${LEAD}`, "i");

const HIVE_TOPIC_RE = /\b(?:protocol|bees?|hive(?:mind)?|swarm|workers?)\b/i;

const modeOf = (s) => (new RegExp(FT, "i").test(s) ? "full_tilt" : new RegExp(WD, "i").test(s) ? "wind_down" : new RegExp(EN, "i").test(s) ? "end_now" : "normal");

/** First protocol named as the object of a switch verb in s, or null. command: only as an order, not inside prose. */
function changeIn(s, { command = true } = {}) {
  for (const re of CHANGE_RES) {
    const m = re.exec(s);
    if (!m || (command && !LEAD_ONLY_RE.test(s.slice(0, m.index)))) continue;
    return { protocol: modeOf(m[1]), phrase: m[0].trim().slice(0, 60) };
  }
  return null;
}

// v1.1.10: "set it to normal" alone is an order to Royal-Swarm. After other words, "it" is the thing those words are about.
/** "it" (or no object at all) in front of the mode. */
const VAGUE_RE = new RegExp(String.raw`\b(?:(?:switch|swap|go|move|flip|put|set|change|turn|bring|get)\s+(?:it|this|that|them|those|these|things)|(?:move|flip|put|set|change|turn|bring|get))\s+(?:back\s+|over\s+)?(?:to|into|in|on|onto)\s+(?:the\s+)?${MODE_ANY}`, "i");
const NO_THING_RE = /^\s*(?:(?:looks?|sounds?)\s+(?:good|great|fine|right)|thanks?(?:\s+you)?|thank\s+you|perfect|great|good(?:\s+(?:job|work|idea))?|nice|cool|awesome|no|wait|fine|done|got\s+it)?[\s.!,;]*$/i;
/** Steps in some app: "open the panel and hit end now". "Open a PR" is work. */
const UI_STEP_RE = /\b(?:open(?:s|ed|ing)?(?!\s+(?:an?\s+)?(?:new\s+)?(?:pr|pull|issue|chat)\b)|click(?:s|ed|ing)?|tap(?:s|ped|ping)?|hover(?:s|ed|ing)?|scroll(?:s|ed|ing)?|drag(?:s|ged|ging)?)\b/i;
/** Another program is named: "in Chrome, switch to normal mode", "switch to normal mode in Excel". */
const OTHER_APP = String.raw`(?:in|on|inside|for)\s+(?:the\s+|my\s+|your\s+)?(?:google\s+|microsoft\s+|ms\s+)?(?:chrome|firefox|edge|safari|brave|opera|excel|word|powerpoint|outlook|teams|notepad|photoshop|blender|unity|unreal|godot|vs\s?code|visual\s+studio|windows|obs|discord|spotify|steam|slack|zoom)\b`;
const OTHER_APP_LEAD_RE = new RegExp(`^\\s*${LEAD}${OTHER_APP}[^,]{0,30}[,;]\\s*$`, "i");
const OTHER_APP_TAIL_RE = new RegExp(`^\\s*(?:(?:mode|protocol)\\s+)?${OTHER_APP}`, "i");

/**
 * Is this order only a step in, or a wish about, something that is not Royal-Swarm? earlier = the user's words before it, head = the ones in
 * the same clause. Many things can be normal, but only the hive has a Full Tilt: there "it" is something else only inside one clause.
 */
function aboutSomethingElse(part, hit, earlier, head, clauseBefore) {
  const at = part.toLowerCase().indexOf(hit.phrase.toLowerCase());
  if (OTHER_APP_LEAD_RE.test(clauseBefore) || (at >= 0 && OTHER_APP_TAIL_RE.test(part.slice(at + hit.phrase.length)))) return true;
  const nothing = (s) => NO_THING_RE.test(s.replace(LEAD_STRIP_RE, ""));
  if (VAGUE_RE.test(part) && !nothing(hit.protocol === "normal" ? earlier + head : head)) return true;
  return UI_STEP_RE.test((earlier + head).split(/[.!?\n]/).pop());
}

/**
 * v1.2.34: does this user-typed text explicitly order a change to a NAMED protocol? Works from every protocol.
 * Returns { protocol, phrase } or null. Questions, negations, deferrals, quotes and plain mentions never match.
 */
export function detectProtocolChange(text) {
  const clean = dropRepro(dropQuotes(cleanUserText(text)));
  let said = ""; let last = "";
  for (const c of clauses(clean)) {
    const earlier = said; const clauseBefore = last;
    said += `${c} `; last = c;
    if (isQuestionClause(c) || NEGATION_RE.test(c) || DEFERRAL_RE.test(c) || CHANGE_DEFERRAL_RE.test(c) || CHANGE_NEGATION_RE.test(c)) continue;
    const body = c.replace(LEAD_STRIP_RE, "");
    const bare = /\?\s*$/.test(c) || OTHER_APP_LEAD_RE.test(clauseBefore) ? null : CHANGE_BARE_RE.exec(body);
    if (bare) return { protocol: modeOf(bare[1]), phrase: body.trim().slice(0, 60) };
    // "fix the header and switch to full tilt": an order after "and" / "then" counts too
    let head = "";
    for (const part of c.split(/\s+(?=(?:and|then)\s+)/i)) {
      const hit = changeIn(part);
      if (hit && !aboutSomethingElse(part, hit, earlier, head, clauseBefore)) return hit;
      head += `${part} `;
    }
  }
  return null;
}

/**
 * v1.2.34: does a choice-card answer order a protocol change? Either the picked option says so itself ("Switch to Full
 * Tilt and run them alongside ..."), or it is a plain yes to a question that proposes exactly one ("Switch to Full Tilt?").
 * A yes never turns work OFF. Returns { protocol, phrase } or null.
 */
export function detectChoiceProtocolChange(items, answers) {
  const list = Array.isArray(items) ? items : [];
  for (let i = 0; i < list.length; i++) {
    const a = Array.isArray(answers) ? answers[i] : null;
    const texts = [...(Array.isArray(a?.selected) ? a.selected : []), ...(a?.other ? [a.other] : [])].map((s) => String(s || ""));
    for (const ans of texts) {
      const direct = detectProtocolChange(ans);
      // "End now" / "Wind down" may answer a question about the user's own project: it must be about the hive to count
      if (direct && (RUNNING_PROTOCOLS.includes(direct.protocol) || HIVE_TOPIC_RE.test(`${list[i]?.question || ""} ${ans}`))) return direct;
      if (!YES_RE.test(ans) || NEGATION_RE.test(ans) || isQuestionClause(ans)) continue;
      const q = String(list[i]?.question || "");
      if (NEGATION_RE.test(q) || (new RegExp(FT, "i").test(q) && /\bnormal\b/i.test(q))) continue;
      const hit = changeIn(q, { command: false });
      if (hit && RUNNING_PROTOCOLS.includes(hit.protocol)) return { protocol: hit.protocol, phrase: `${ans.trim().slice(0, 20)}: ${hit.phrase}`.slice(0, 60) };
    }
  }
  return null;
}

/**
 * v1.2.34: the protocol a switch_protocol approval card asks for: its explicit `protocol`, else the one its label names,
 * else null (a plain "let bees start" card, which lifts END NOW / WIND DOWN to Normal).
 */
export function permissionTargetProtocol(perm) {
  if (RUNNING_PROTOCOLS.includes(perm?.protocol)) return perm.protocol;
  const label = String(perm?.label || "");
  if (!new RegExp(FT, "i").test(label)) return null;
  if (/\bnormal\b/i.test(label)) return changeIn(label, { command: false })?.protocol === "full_tilt" ? "full_tilt" : null;
  return "full_tilt";
}

/** Which protocol a chat start should switch to: what they named, else the last running protocol, else Normal. */
export function chatStartTarget(intent, lastRunning) {
  if (intent?.protocol && RUNNING_PROTOCOLS.includes(intent.protocol)) return intent.protocol;
  return RUNNING_PROTOCOLS.includes(lastRunning) ? lastRunning : "normal";
}

// ==== "Stop everything" — an order to this chat, typed by the user (WRK-32) ====
const STOP_WHAT = String.raw`(?:everything|it\s+all|them\s+all|all\s+of\s+(?:it|them|this)|(?:all\s+(?:of\s+)?)(?:the\s+|your\s+|my\s+|these\s+|those\s+)?(?:(?:running|active|queued|studio|hive|royal[-\s]?swarm|rsds|hivemind)\s+)*(?:bees?|workers?|agents?|jobs?|tasks?|work)|(?:the\s+|your\s+)(?:bees|workers|agents)|every\s+(?:bee|worker|agent|job|task))`;
const STOP_TAIL = String.raw`(?:\s+(?:now|right\s+now|right\s+away|immediately|at\s+once|asap|please|pls|here|in\s+(?:this|the)\s+chat|for\s+now|bro|thanks))*`;
/** The whole clause is the order, so "stop everything from flickering" and "stop all animations" are ordinary requests. */
const STOP_ORDER_RE = new RegExp(String.raw`^(?:stop|halt|cancel|abort|kill|end)\s+(?:absolutely\s+)?${STOP_WHAT}${STOP_TAIL}\s*[.!,;]*$`, "i");
/** What people say before the order: "no no", "wait", "hey queen bee". Nothing else may stand in front of it. */
const STOP_INTRO_RE = new RegExp(String.raw`^(?:(?:no+|nope|wait|whoa|woah|hold\s+(?:on|up)|stop|omg|oh)\s*)+[.!,;]*$`, "i");
/** The same words without a comma, as dictation writes them: "no stop all bees now". */
const STOP_FILLER_RE = /^(?:(?:no+|nope|wait|whoa|woah|hold\s+(?:on|up)|omg|oh|ok(?:ay)?)\s+)+/i;
/** "Tasks" and "jobs" are also things of the user's own project: they count only when the words say whose they are. */
const STOP_GENERIC_RE = /\b(?:jobs?|tasks?)\b/i;
const STOP_OURS_RE = /\b(?:your|studio|hive|royal[-\s]?swarm|rsds|hivemind|hmd|queen|bees?|here|in\s+(?:this|the)\s+chat)\b/i;
const STOP_LIMIT_RE = /^\W*(?:(?:and|but|then|just)\s+)*(?:if|when(?:ever)?|once|after|unless|until|except|excluding|besides|minus|only|(?:apart|aside)\s+from|other\s+than|save\s+for|as\s+soon|from|that|which|not|or)\b/i;
/** "keep the docs bee", "leave X running", "let it finish", "don't stop X". "Keep me posted" and "leave it as it is" spare nobody. */
const STOP_SPARE_RE = new RegExp(String.raw`^\W*(?:(?:and|but|then|just|please|pls|also|only|ok(?:ay)?|you\s+can)\s+)*(?:(?:keep|leave|let|spare|skip)\s+(?:(?!(?:it|them|this|that|these|those|everything|all|things|me|us)\b)\S|(?:\S+\s+){1,3}(?:running|run|going|go\s+on|alive|working|finish|continue|alone)\b)|(?:don'?t|do\s+not|never)\s+(?:stop|halt|cancel|abort|kill|end|interrupt|terminate|suspend)\b)`, "i");
/** The same further on in the message, where "keep the footer" is usually part of the next request: only about a bee or its work. */
const STOP_SPARE_LATER_RE = /\b(?:(?:keep|leave|let|spare)(?!\s+(?:me|us)\b)|except|excluding|apart\s+from|aside\s+from|other\s+than|(?:don'?t|do\s+not|never)\s+(?:stop|halt|cancel|abort|kill|end|terminate|suspend|pause|touch|disturb|bother))\b.*\b(?:bees?|workers?|agents?|running|alive)\b|\b(?:bees?|workers?|agents?|jobs?|tasks?|one)\s+(?:can|may|should|must)\s+(?:stay|keep|continue|go\s+on|finish|run)\b|\b(?:don'?t|do\s+not|never)\s+interrupt\b/i;

/**
 * v2.12.2: does this user-typed text open with the order to stop everything? -> { phrase, rest } or null. rest = the message
 * says more, which is still answered. Questions, quotes, code, conditions, exceptions and plain mentions never match.
 */
export function detectStopOrder(text) {
  const clean = cleanUserText(text).replace(/(^|\s)(["“])(?!\s)[^"“”\n]*["”]/g, " \u0000 "); // a quote leaves a mark, so what stood around it never looks like an order
  const parts = clauses(clean).flatMap((c) => c.split(/\s+(?=(?:and|then)\s+)/i));
  let i = 0;
  while (i < parts.length && (STOP_INTRO_RE.test(parts[i]) || LEAD_ONLY_RE.test(parts[i].replace(/[.!,;]+$/, "")))) i++;
  if (i >= parts.length) return null;
  const order = parts[i].replace(STOP_FILLER_RE, "").replace(LEAD_STRIP_RE, "").trim();
  if (/\?\s*$/.test(parts[i]) || !STOP_ORDER_RE.test(order)) return null;
  if (STOP_GENERIC_RE.test(order) && !STOP_OURS_RE.test(parts.slice(0, i + 1).join(" "))) return null; // "kill all tasks" may be about the user's own app
  const at = clean.indexOf(parts[i]) + parts[i].length;
  if (/^\s*(?:but|however)\b/i.test(clean.slice(at))) return null; // "stop everything but the docs bee"
  const rest = parts.slice(i + 1);
  const next = rest.find((c) => !LEAD_ONLY_RE.test(c.replace(/[.!,;]+$/, ""))) || ""; // "stop everything, please, just keep the docs bee"
  if (rest.length && (STOP_LIMIT_RE.test(next) || STOP_SPARE_RE.test(next) || rest.some((c) => STOP_SPARE_LATER_RE.test(c)))) return null; // somebody is spared: Queen Bee sorts that out
  return { phrase: order.slice(0, 60), rest: rest.length > 0 };
}
