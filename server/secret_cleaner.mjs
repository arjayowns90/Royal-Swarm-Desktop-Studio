// v1.3.1 (DAT-23): the one way to take marks out of a text without putting a password or key back together, and the one way to add the
// general cleaner to the app's own. Pure and synchronous. keystore.mjs and secret_patterns.mjs reach no store, so every module can use it.
import { CRED_PREFIXES, scrubWorkerText } from "./keystore.mjs";
import { KEY_SHAPE_STARTS } from "./secret_patterns.mjs";

const MAX_PASSES = 12;
const EDGE_CHARS = 512; // so much on each side of a mark decides if the two sides belong together
const PAIR_CHARS = 64; // the longest key that needs an edge on both sides is much shorter
const GONE = "[redacted]";
const HIDDEN = /\p{Cf}/gu; const ONE_HIDDEN = /^\p{Cf}$/u;
/** A space can only help a key whose first signs are known: a stored key is found behind a letter too. Most marks stand nowhere near one, and that saves the long look. */
const KEY_NEAR = new RegExp(CRED_PREFIXES.map((s) => s.replace(".", "\\.")).join("|"), "i");
const combined = new WeakSet();

/**
 * The cleaner to use: `scrub` (it knows the stored keys) and then the general shapes of scrubWorkerText(). Without one the general shapes
 * alone, never nothing. A cleaner that was made here is returned as it is.
 */
export function combineScrub(scrub) {
  if (combined.has(scrub)) return scrub;
  const own = typeof scrub === "function" ? scrub : null;
  const both = (text) => scrubWorkerText(String((own ? own(String(text ?? "")) : text) ?? ""));
  combined.add(both);
  return both;
}

/** How much of a text can still be read. */
const shown = (text) => text.replace(/\[redacted\]|\s/g, "").length;

/** What a cleaner writes in place of a secret: a word in brackets, or a few signs. Anything else could be text, so it is not taken over. */
const BRACKET_WORD = /\[[a-z][a-z -]{1,20}\]/gi; const SHORT_WORD = /^(?:\[[a-z][a-z -]{1,20}\]|[^\p{L}\p{N}\s]{0,3})$/iu;

/**
 * What did the cleaner hide in `text` to get `out`? [from, to, word] each. The pieces between the words are looked for from the left and from
 * the right: where both agree, that is the place. A piece that could stand in two places counts as hidden too, and when the answer cannot be
 * explained like this, all between the first and the last change does.
 */
function hiddenParts(text, out) {
  const words = new Set([GONE, ...(out.match(BRACKET_WORD) || []).filter((w) => !text.includes(w))]);
  const pieces = [""]; const between = []; let read = 0; // pieces[i], between[i], pieces[i + 1] ...
  for (const m of out.matchAll(BRACKET_WORD)) if (words.has(m[0])) { pieces[pieces.length - 1] = out.slice(read, m.index); between.push(m[0]); pieces.push(""); read = m.index + m[0].length; }
  pieces[pieces.length - 1] = out.slice(read);
  const first = pieces[0]; const last = pieces.at(-1); const end = text.length - last.length; const places = [0];
  let fits = between.length > 0 && first.length <= end && text.startsWith(first) && text.endsWith(last);
  for (let i = 1, from = first.length; fits && i < between.length; i++) { const at = text.indexOf(pieces[i], from); fits = at >= 0 && at + pieces[i].length <= end; places[i] = at; from = at + pieces[i].length; }
  if (fits) {
    for (let i = between.length - 1, to = end; i > 0; i--) { const at = text.lastIndexOf(pieces[i], to - pieces[i].length); if (at !== places[i]) places[i] = -1; to = at; }
    const parts = []; let from = first.length; let word = between[0];
    for (let i = 1; i < between.length; i++) if (places[i] >= 0 && pieces[i]) { parts.push([from, places[i], word]); from = places[i] + pieces[i].length; word = between[i]; }
    return [...parts, [from, end, word]];
  }
  let a = 0; let b = 0; const most = Math.min(text.length, out.length);
  while (a < most && text[a] === out[a]) a++;
  while (b < most - a && text.at(-1 - b) === out.at(-1 - b)) b++;
  const word = out.slice(a, out.length - b); return [[a, text.length - b, SHORT_WORD.test(word) ? word : GONE]];
}

/**
 * The text without secrets, marks and invisible signs, in one pass: taking one mark out never leaves another one behind. It is read in
 * several ways, because each finds keys the others miss, and what ONE of them hides stays hidden:
 *   as it was written, and without the invisible signs: a stored key may hold a mark itself;
 *   with both sides of every mark joined: a key that was split is whole again;
 *   with a space where joining would hide less: a key that was whole is not seen behind a letter ("Token<mark>ghp_...");
 *   from one mark to a later one: a key with a word glued to both ends ("Token<mark>AKIA...<mark>js").
 */
function cleanOnce(text, marks, mask) {
  const signs = text.search(HIDDEN) >= 0;
  if (!signs && !marks.some((m) => text.includes(m))) return mask(text);
  const out = []; const from = []; const cuts = []; // from: the place of a sign in `text`; cuts: where a mark was, in rising order
  const cut = (n) => { out.length = from.length = n; while (cuts.length && cuts.at(-1) >= n) cuts.pop(); cuts.push(n); };
  const seen = []; const seenFrom = []; let place = 0; // the text without the invisible signs alone
  for (const sign of text) {
    const here = place; place += sign.length;
    if (ONE_HIDDEN.test(sign)) { cut(out.length); continue; }
    for (let i = 0; i < sign.length; i++) { out.push(sign[i]); from.push(here + i); if (signs) { seen.push(sign[i]); seenFrom.push(here + i); } }
    const mark = marks.find((m) => sign === m.at(-1) && out.length >= m.length && out.slice(-m.length).join("") === m);
    if (mark) cut(out.length - mark.length);
  }
  const hidden = new Array(text.length); // the word that stands for this sign, when one of the readings hides it
  const read = (part, placeOf) => { const answer = mask(part); if (answer !== part) for (const [a, b, word] of hiddenParts(part, answer)) for (let i = a; i < b; i++) { const at = placeOf(i); if (at >= 0) hidden[at] ??= word; } };
  const all = out.join("");
  read(text, (i) => i); if (signs) read(seen.join(""), (i) => seenFrom[i]); read(all, (i) => from[i]);

  let done = ""; const doneFrom = []; let start = 0;
  const take = (to) => { done += all.slice(start, to); for (; start < to; start++) doneFrom.push(from[start]); };
  for (const [n, at] of cuts.entries()) {
    take(at);
    if (KEY_SHAPE_STARTS.some((s) => all.slice(at, at + s.length).toLowerCase() === s)) for (let k = n + 1; k < cuts.length && cuts[k] - at <= PAIR_CHARS; k++) read(all.slice(at, cuts[k]), (i) => from[at + i]);
    if (!/\S$/.test(done.slice(-1)) || !/^\S/.test(all.slice(at, at + 1))) continue;
    const left = done.slice(-EDGE_CHARS); const right = all.slice(at, at + EDGE_CHARS);
    if (!KEY_NEAR.test(left) && !KEY_NEAR.test(right.slice(0, PAIR_CHARS))) continue;
    if (shown(mask(`${left} ${right}`)) < shown(mask(left + right))) { done += " "; doneFrom.push(-1); }
  }
  take(all.length); read(done, (i) => doneFrom[i]);

  let result = ""; let gone = false; const isGone = (i) => hidden[doneFrom[i]] !== undefined;
  for (let i = 0; i < done.length; i++) {
    const now = doneFrom[i] < 0 ? gone && isGone(i + 1) : isGone(i); // a space that was put in goes when both sides of it do
    if (!now) result += done[i]; else if (!gone) result += hidden[doneFrom[i]];
    gone = now;
  }
  return result;
}

/**
 * The text without hidden signs, secrets and marks, or "" when it never comes to rest. Cut it to size only after this.
 * marks = fixed texts to take out. tidy(text) = what else the caller changes (line ends, lines only the server may write); it runs in every pass.
 */
export function cleanUntilStable(raw, { scrub, marks = [], tidy = (text) => text } = {}) {
  const mask = combineScrub(scrub);
  let text = cleanOnce(String(raw ?? "").toWellFormed(), marks, mask);
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const next = cleanOnce(tidy(text), marks, mask);
    if (next === text) return text;
    text = next;
  }
  return "";
}
