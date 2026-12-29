// v2.13.0 Councils: what the seats get to read. Planning = the request and the files the user chose; code check = the frozen change,
// whole. Reads only. Anything that cannot be attached is an error with a sentence, never a silent gap (WRK-35, WRK-38).
import fs from "node:fs";
import path from "node:path";
import { git } from "./checkpoints.mjs";
import { DIFF_CONFIG, DIFF_FLAGS, safeParts, skippedNote } from "./diff_parts.mjs";
import { isSourceCode, secretName, secretText, textEncoding } from "./uncommitted_files.mjs";

export const MAX_CHOSEN_FILES = 40;
const MAX_FILE_BYTES = 400_000;
const refuse = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };
const inside = (root, p) => { const r = path.relative(root, p); return Boolean(r) && !/^\.\.(?:[\\/]|$)/.test(r) && !path.isAbsolute(r); }; // "..notes.txt" is an ordinary name
const slash = (p) => p.replace(/\\/g, "/");

/** Text of a file, or null for a binary one. */
function readText(file, size) {
  if (size > MAX_FILE_BYTES) return { big: true };
  const raw = fs.readFileSync(file);
  const enc = textEncoding(raw);
  return enc === null ? { binary: true } : { text: enc === "utf16be" ? Buffer.from(raw.subarray(0, raw.length & ~1)).swap16().toString("utf16le") : raw.toString(enc).replaceAll("\0", "") };
}

/** The files the user picked for a planning council, word for word. */
export function chosenFiles(projectPath, files = []) {
  if (!Array.isArray(files) || files.length > MAX_CHOSEN_FILES || !files.every((f) => typeof f === "string" && f.trim() && f.length <= 500)) refuse(`Choose at most ${MAX_CHOSEN_FILES} files.`, 400);
  const root = fs.realpathSync.native(path.resolve(projectPath));
  return [...new Set(files.map((f) => f.trim()))].map((rel) => {
    let file;
    let st;
    try {
      file = fs.realpathSync.native(path.resolve(root, rel));
      st = fs.statSync(file);
    } catch { refuse(`"${rel}" was not found in this project.`, 400); }
    if (!inside(root, file) || !st.isFile()) refuse(`"${rel}" is not a file of this project.`, 400);
    const name = slash(path.relative(root, file));
    if (secretName(name)) refuse(`"${name}" can hold passwords or keys, so it is never sent to a council.`, 400);
    const r = readText(file, st.size);
    if (r.big) refuse(`"${name}" is too big to attach (${Math.ceil(st.size / 1000)} KB).`, 413);
    if (r.binary) refuse(`"${name}" is not a text file, so a council cannot read it.`, 400);
    if (secretText(r.text)) refuse(`"${name}" seems to hold a password or key, so it is never sent to a council.`, 400);
    return `FILE ${name}\n${r.text}`;
  }).join("\n\n");
}

/**
 * Everything in the project folder that is not committed yet, as one diff with the new files in full. "" = nothing changed. A file
 * that can hold a secret, also a deleted or a staged one, is only named. When nothing but such names is left, there is nothing to check.
 */
export async function workingChange(projectPath) {
  const top = await git(["rev-parse", "--show-toplevel"], { cwd: projectPath });
  if (!top.ok) refuse("This project is not saved with Git, so there is no frozen change to check. Use Planning instead, or check a finished Studio job.");
  const diff = await git([...DIFF_CONFIG, "diff", ...DIFF_FLAGS, "--stat", "--patch", "HEAD", "--", "."], { cwd: projectPath });
  if (!diff.ok) refuse("The change could not be read from Git. Nothing was started.");
  const fresh = await git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."], { cwd: projectPath });
  if (!fresh.ok) refuse("The new files could not be listed. Nothing was started.");
  const safe = readableChange(diff.stdout);
  let shown = safe.shown;
  const added = fresh.stdout.split("\0").filter(Boolean).map((rel) => {
    const file = path.join(projectPath, rel);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) return `NEW FILE ${rel} (not a normal file, not attached)`;
    if (secretName(rel)) return `NEW FILE ${rel} (can hold passwords or keys, not attached)`;
    const r = readText(file, st.size);
    if (r.big || r.binary) return `NEW FILE ${rel} (${r.big ? "too big" : "binary"}, ${st.size} bytes, not attached)`;
    if (secretText(r.text)) return `NEW FILE ${rel} (seems to hold a password or key, not attached)`;
    shown = true;
    return `NEW FILE ${rel}\n${r.text}`;
  });
  if (!shown && (added.length || safe.text)) refuse("Only files that cannot be attached were changed (passwords, keys, binary or very big files), so there is nothing to check. Nothing was started.");
  return [safe.text, ...added].filter(Boolean).join("\n\n");
}
/** A Git difference without the files that can hold a secret: { text, shown }. shown = at least one line of a change can be read. */
export function readableChange(diff) {
  const safe = safeParts(diff, { secretName, secretText, isCode: isSourceCode });
  if (safe.strange) refuse("The change holds a file whose name could not be read, so nobody can say what is in it. Nothing was started.");
  return { text: [`${safe.lead}${safe.kept.map((p) => p.text).join("")}`.trim(), ...safe.skipped.map(skippedNote)].filter(Boolean).join("\n\n"), shown: safe.kept.length > safe.unread.length };
}

/** A file nobody could read counts as more than a small change (council_presets.mjs calls up to 200 lines small). */
const UNKNOWN_LINES = 201;
/** How big a change is, for the recommendation. v1.1.10: every line of a new file counts, and a file that is not attached is never small. */
export function changeSize(text) {
  const s = String(text || "");
  let lines = 0; let fresh = false;
  for (const l of s.split("\n")) {
    if (/^(?:NEW|CHANGED) FILE /.test(l)) { const unread = /\([^()]*not attached\)\s*$/.test(l); fresh = l.startsWith("NEW") && !unread; if (unread) lines += UNKNOWN_LINES; }
    else if (fresh ? l.trim() : /^[+-](?![+-]{2} )/.test(l)) lines++;
  }
  return { files: (s.match(/^(?:diff --git |NEW FILE |CHANGED FILE |FILE )/gm) || []).length, lines };
}
