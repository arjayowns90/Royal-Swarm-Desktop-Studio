// v1.1.10: the one reader of planned.md. Plan panel, Start Work, Queen Bee's ops and Ever-Buzz all see the same headings and boxes.
//  - A byte mark at the start belongs to the file, not to its first heading. It stays when the file is written.
//  - An example inside a closed code fence is no work. A fence that is never closed hides nothing.
//  - "- [ ]", "* [ ]", "+ [ ]", "1. [ ]" and "1) [ ]" are boxes.
//  - Every line keeps its own line ending, so one tick changes one character.

const HEADING_RE = /^#{1,6}\s+(.*)$/;
const ITEM_RE = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)\[([ xX])\]\s+(.*)$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

/** For every line: is it part of a closed code fence? */
function fenced(rows) {
  const marks = rows.map((r) => { const m = FENCE_RE.exec(r.text); return m ? { char: m[1][0], size: m[1].length, info: m[2] } : null; });
  const inside = rows.map(() => false);
  const never = { "`": Infinity, "~": Infinity }; // a fence of this size, or a longer one, is not closed any more: no second search
  for (let i = 0; i < rows.length; i++) {
    const open = marks[i];
    if (!open || open.size >= never[open.char] || (open.char === "`" && open.info.includes("`"))) continue;
    let end = i + 1;
    while (end < rows.length && !(marks[end]?.char === open.char && marks[end].size >= open.size && !marks[end].info.trim())) end++;
    if (end >= rows.length) { never[open.char] = open.size; continue; }
    inside.fill(true, i, end + 1);
    i = end;
  }
  return inside;
}

/**
 * -> { bom, eol, rows: [{ text, eol, heading: title | null, item: { done, text, raw, at } | null }] }. The row number is the line number.
 * at = where "[" stands in the line. eol = the ending of a line that is added where no neighbour has one.
 */
export function readPlanText(source) {
  const all = String(source ?? "");
  const bom = all.startsWith("\uFEFF") ? "\uFEFF" : "";
  const rows = [...all.slice(bom.length).matchAll(/([^\n]*?)(\r?\n|$)/g)].filter((m) => m[0]).map((m) => ({ text: m[1], eol: m[2], heading: null, item: null }));
  const inside = fenced(rows);
  rows.forEach((r, i) => {
    if (inside[i]) return;
    const h = HEADING_RE.exec(r.text);
    if (h) { r.heading = h[1].trim(); return; }
    const m = ITEM_RE.exec(r.text);
    if (m) r.item = { done: m[2] !== " ", text: m[3].trim(), raw: m[3], at: m[1].length };
  });
  return { bom, eol: all.includes("\r\n") ? "\r\n" : "\n", rows };
}

/** The text again, byte for byte where nothing was changed. */
export const planTextOf = (plan) => plan.bom + plan.rows.map((r) => r.text + r.eol).join("");

/** Tick or untick one row. Nothing but the one character changes. */
export function setPlanBox(row, done) {
  row.text = `${row.text.slice(0, row.item.at)}[${done ? "x" : " "}]${row.text.slice(row.item.at + 3)}`;
  row.item.done = done;
}

/** Put new lines in front of row `at` (rows.length = at the end). They take the line ending of the line above them. */
export function insertPlanRows(plan, at, texts) {
  const eol = plan.rows[at - 1]?.eol || plan.rows[at]?.eol || plan.eol;
  const fresh = readPlanText(texts.map((t) => t + eol).join("")).rows;
  const above = plan.rows[at - 1];
  if (above && !above.eol && fresh.length) { above.eol = eol; fresh[fresh.length - 1].eol = ""; } // the file had no last line ending, and it gets none
  plan.rows.splice(at, 0, ...fresh);
}

/** Where a new item of the heading in row `h` goes: behind its last line that is not blank. */
export function endOfPlanSection(plan, h) {
  let j = h + 1;
  while (j < plan.rows.length && plan.rows[j].heading === null) j++;
  while (j > h + 1 && plan.rows[j - 1].text.trim() === "") j--;
  return j;
}

/** The waves (headings with at least one box): [{ title, line, done, total, items: [{ line, text, done }] }], line = 0-based. */
export function planWavesOf(source) {
  const waves = []; let cur = null;
  readPlanText(source).rows.forEach((r, line) => {
    if (r.heading !== null) waves.push(cur = { title: r.heading, line, done: 0, total: 0, items: [] });
    else if (r.item && cur) { cur.total++; if (r.item.done) cur.done++; cur.items.push({ line, text: r.item.text, done: r.item.done }); }
  });
  return waves.filter((w) => w.total > 0);
}

/** How many boxes are ticked. */
export const tickedBoxes = (source) => readPlanText(source).rows.filter((r) => r.item?.done).length;
