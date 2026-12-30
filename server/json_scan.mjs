/**
 * v1.1.11: how many characters a reader of a model's answer may look at in all when it tries one "{" after the other. An answer of thousands of
 * open braces is given up as "not readable" after a moment. Giving up must never count as an approval.
 */
export const SCAN_WORK_MAX = 20_000_000;
/** End index (exclusive) of the JSON value that starts at `from`, or -1. Strings and escapes are respected. */
export function jsonEnd(text, from) {
  let depth = 0; let inStr = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") { depth--; if (!depth) return i + 1; }
  }
  return -1;
}
