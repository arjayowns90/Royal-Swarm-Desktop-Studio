// v2.17.0: one reader for a Git difference that goes to a model. It splits the text at its files, knows BOTH names of a rename, and
// takes out every file that can hold a password or key: by its name, or by a line of the difference itself (a deleted key is still
// in there). Pure text, no process. Used by the councils and by "Check and live test" (WRK-38, HST-23), and by the Diffs tab, which keeps
// the name of such a file and hides what is in it (DAT-17).

/** Git settings of the user (noprefix, mnemonicPrefix, quotepath, own prefixes) never change how these differences look. */
export const DIFF_CONFIG = Object.freeze(["-c", "core.quotepath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false"]);
export const DIFF_FLAGS = Object.freeze(["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"]);

const ESCAPES = Object.freeze({ t: "\t", n: "\n", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", '"': '"', "\\": "\\" });
/** Git puts a name with a tab, quote or backslash in "..." and escapes it like C does. */
const unquote = (s) => (/^".*"$/s.test(s) ? s.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (m, c) => (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : ESCAPES[c] ?? c)) : s);
/** "a/x" -> "x", "/dev/null" -> "" (no such side), anything else -> null: not a header this app asked for. */
function sideName(raw, prefix) {
  const name = unquote(String(raw).replace(/\t$/, ""));
  return name === "/dev/null" ? "" : name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : null;
}
/** How the difference of one file starts. "--cc" and "--combined": a file with an open merge conflict, compared with both sides at once. */
const FILE_START = /^diff --(?:git|cc|combined) /gm;
/** The part of a file's difference before its first change. A combined one has "@@@", one more "@" for every further side. */
const headOf = (part) => { const at = part.search(/\n@@+ /); return at < 0 ? part : part.slice(0, at + 1); };

/** Both names of one file in a difference: { old, file }. null = the header is not one this app can read. */
export function diffNames(part) {
  const lines = headOf(part).split("\n");
  const value = (word) => { const l = lines.find((x) => x.startsWith(word)); return l === undefined ? undefined : l.slice(word.length); };
  const both = /^diff --(?:cc|combined) (.+)$/s.exec(lines[0]); // one name, without a/ or b/
  if (both) { const name = unquote(both[1].replace(/\t$/, "")); return { old: name, file: name, combined: true }; }
  if (!lines[0].startsWith("diff --git ")) return null;
  const from = value("rename from ") ?? value("copy from ");
  const to = value("rename to ") ?? value("copy to ");
  if (from !== undefined && to !== undefined) return { old: unquote(from), file: unquote(to) };
  const minus = value("--- "); const plus = value("+++ ");
  if (minus !== undefined && plus !== undefined) {
    const a = sideName(minus, "a/"); const b = sideName(plus, "b/");
    return a === null || b === null || (!a && !b) ? null : { old: a || b, file: b || a };
  }
  const rest = lines[0].slice("diff --git ".length); // a new empty file, a new mode or a binary file: both names are the same
  const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
  const half = (rest.length - 1) / 2;
  const [x, y] = quoted ? [quoted[1], quoted[2]] : [rest.slice(0, half), rest.slice(half + 1)];
  const a = sideName(x, "a/"); const b = sideName(y, "b/");
  return a && a === b ? { old: a, file: b } : null;
}

/** Where each file begins. Only a line feed starts a new line: "m" also counts a lone CR and U+2028, and those can stand inside a line. */
const fileStarts = (s) => [...s.matchAll(FILE_START)].map((m) => m.index).filter((i) => i === 0 || s[i - 1] === "\n");
/** Text before the first file (a --stat list, or something that does not belong there). */
export function diffLead(diff) {
  const s = String(diff ?? "");
  const [at = s.length] = fileStarts(s);
  return s.slice(0, at);
}
/** A Git difference as [{ file, old, text }], word for word: joined again it is the same text. Only a line feed starts a new line. */
export function splitByFile(diff) {
  const text = String(diff ?? "");
  const at = fileStarts(text);
  return at.map((from, i) => {
    const part = text.slice(from, at[i + 1] ?? text.length);
    const names = diffNames(part);
    return { file: names?.file || "unknown file", old: names?.old || names?.file || "unknown file", known: Boolean(names), combined: Boolean(names?.combined), text: part };
  });
}
/** The lines of a file's difference as they stand in the file, without the +, - or space in front (one for every side it is compared with). */
export function diffLines(part) {
  const body = part.slice(headOf(part).length);
  const sides = Math.max(1, (/^@+/.exec(body)?.[0].length ?? 2) - 1);
  return body.split("\n").map((l) => (/^@@+ /.test(l) ? l.replace(/^@@+ [^@]*@@+ ?/, "") : l.slice(sides))).join("\n");
}
/** Does this part show something a reviewer can judge? A binary file only says that it differs. */
const readable = (part) => /\n@@+ /.test(part) || !/\nBinary files (?:.* )?differ/.test(part);

/**
 * -> { lead, kept: [{ file, old, text }], skipped: [{ file, why: "name" | "text" }], unread: [file], strange: boolean }
 * kept = what may go to a model, binary files included. unread = kept files without a readable line. strange = a header or a first
 * line that is not understood, so nobody can say what is in it.
 */
export function safeParts(diff, { secretName = () => false, secretText = () => false, isCode = () => false } = {}) {
  const parts = splitByFile(diff);
  const kept = []; const skipped = [];
  for (const p of parts) {
    const why = secretName(p.file) || secretName(p.old) ? "name" : secretText(diffLines(p.text), { code: isCode(p.file) && isCode(p.old) }) ? "text" : null;
    if (why) skipped.push({ file: p.old !== p.file && secretName(p.old) ? `${p.old} -> ${p.file}` : p.file, why }); else kept.push(p);
  }
  return { lead: diffLead(diff), kept, skipped, unread: kept.filter((p) => !readable(p.text)).map((p) => p.file), strange: parts.some((p) => !p.known || p.combined) };
}
/** What stands in a difference instead of the content of a file that can hold a password or key. */
export const HIDDEN_NOTE = Object.freeze({ name: "Content hidden: this file can hold passwords or keys.", text: "Content hidden: these changes seem to hold a password or key." });
/**
 * The same difference for the user's screen (DAT-17): every file stays in the list with its header, but a file that can hold a password or
 * key shows a note instead of its lines. checks: { secretName, secretText, isCode }. Text past `max` characters is never shown, so it is not read.
 */
export function maskSecretParts(diff, checks, { max = Infinity } = {}) {
  let out = diffLead(diff);
  for (const p of splitByFile(diff)) {
    if (out.length > max) { out += p.text; continue; } // only counted: the caller cuts at max
    const why = safeParts(p.text, checks).skipped[0]?.why;
    out += why ? `${headOf(p.text).trimEnd()}\n${HIDDEN_NOTE[why]}\n` : p.text;
  }
  return out;
}
export const skippedNote = ({ file, why }) => `CHANGED FILE ${file} (${why === "name" ? "can hold passwords or keys" : "seems to hold a password or key"}, not attached)`;
