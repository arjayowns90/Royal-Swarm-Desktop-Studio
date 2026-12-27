// v2.12.0: docs/WORKFLOW_CONTRACTS.md against the code. Every table row on that page names a constant, its value and the file
// that holds it. Both sides are read as text from the scanned repo, so a change on one side alone is a finding.
import { stripJsComments } from "./_scan.mjs";

export const CONTRACTS_DOC = "docs/WORKFLOW_CONTRACTS.md";
const ROW_RE = /^\| `([A-Z][A-Z0-9_]+)` \| (.+?) \| ([\w./-]+\.m?js) \|/;

/** The value of `export const NAME = …;` as the page writes it: a plain number, or list items joined with ", ". null = not found. */
function codeValue(src, name) {
  const m = new RegExp(`\\bexport const ${name} = ([^;\\n]+);`).exec(src);
  if (!m) return null;
  const expr = m[1].trim();
  if (/^[\d_.\s*]+$/.test(expr)) return String(expr.replace(/_/g, "").split("*").reduce((a, b) => a * Number(b), 1));
  const items = [...expr.matchAll(/"([^"]*)"/g)].map((x) => x[1]);
  return items.length ? items.join(", ") : null;
}

/** names: the constants this contract needs. A row that is missing, or that says something else than the code, is a problem. */
export function contractProblems(ctx, names) {
  const doc = ctx.text(CONTRACTS_DOC) || "";
  const rows = new Map();
  for (const m of doc.split("\n").map((l) => ROW_RE.exec(l)).filter(Boolean)) {
    if (rows.has(m[1])) throw new Error(`${CONTRACTS_DOC}: ${m[1]} stands in two table rows, so one of them would be ignored`);
    rows.set(m[1], { value: m[2].trim(), file: m[3] });
  }
  const out = [];
  for (const name of names) {
    const row = rows.get(name);
    if (!row) { out.push(`${CONTRACTS_DOC}: the row of ${name} is missing`); continue; }
    const real = codeValue(stripJsComments(ctx.text(row.file) || ""), name);
    if (real === null) out.push(`${row.file}: ${name} is missing, but ${CONTRACTS_DOC} names it`);
    else if (real !== row.value) out.push(`${row.file}: ${name} is "${real}", but ${CONTRACTS_DOC} says "${row.value}"`);
  }
  return out;
}
