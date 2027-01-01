// v2.9.0 (docs/DESIGN_RULES.md MTH-05): the server's own checks for stand-ins and missing assets.
//
//  - Four curated detectors, code only. A contract picks one and gives it plain words and path globs; it never brings a
//    pattern, so nothing here can be made slow or be made to run something.
//  - A clear hit blocks the change. An unclear one is a debt: visible, it keeps the gate closed, and it costs no attempt.
//  - Finding nothing never means the asset exists: auditObligations() answers that on its own, from the files on disk.
//  - Only grants the server hands in count. Comments in the code ("METHOD_OK" and the like) are never read as permission.
// v1.1.6 (MTH-09): the two text detectors look at what a job made, not at what it found. A finding is known by its line, not by its number.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decodePng, luminance, meanAndDeviation } from "./image_metrics.mjs";
import { BASELINE_FILE, EXPORT_DIR, EXPORT_FILES, isServerContractFile, matchesAny, matchesGlob, untouchedExports, validateGlob } from "./methods.mjs";
import { SCAN_SKIP_DIRS } from "./studio_ownership.mjs";
import { arr } from "./shared_utils.mjs";

/** The largest text file that is read, now and as it was before a job (MTH-10). A larger script is named as not checked, never called clean. */
const MAX_TEXT_BYTES = 16 * 1024 * 1024;
/** The search for users of an asset reads many files, so it stops at smaller ones. */
const MAX_CONSUMER_BYTES = 1024 * 1024;
/** So much text of large files is read in one check; the files after that are named and looked at by the next one. */
const MAX_LARGE_TEXT_TOTAL = 256 * 1024 * 1024;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_FILES_CHECKED = 4000;
/** So many unclear findings of one check are listed. A clear one is never left out, and a file whose finding is not listed is named in LIMIT_KEY. */
const MAX_HITS = 200;
/** The hit, and the open debt, for files that were not completely looked at: rest = their paths. It stays open until each of them was. */
export const LIMIT_KEY = "limit|files";
export const limitHit = (rest) => ({ key: LIMIT_KEY, ruleId: "MTH-05", pillarId: null, detector: "limit", tier: "flag", file: rest[0], line: null, detail: `${rest.length === 1 ? "1 changed file was" : `${rest.length} changed files were`} not completely checked yet`, rest });
const WALK_MAX_ENTRIES = 40_000;
const WALK_MAX_BYTES = 96 * 1024 * 1024;
/** A picture below this size in either direction is suspicious; pixel art starts at 16 x 16. */
const TINY_SIDE = 16;
/** Colour spread (0..255) under which a picture counts as one flat colour. */
const FLAT_SPREAD = 1;

export const IMAGE_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tga", ".psd", ".exr", ".hdr", ".svg"]);
export const ASSET_EXTENSIONS = Object.freeze([...IMAGE_EXTENSIONS, ".glb", ".gltf", ".fbx", ".obj", ".blend", ".uasset", ".umap", ".wav", ".ogg", ".mp3", ".flac", ".ttf", ".otf"]);
/** Files that can use an asset. Import side files (.import, .meta) describe an asset, so they never count as its user. */
const CONSUMER_EXTENSIONS = new Set([".gd", ".tscn", ".tres", ".gdshader", ".cs", ".unity", ".prefab", ".mat", ".controller", ".cpp", ".cc", ".c", ".h", ".hpp", ".ini", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".html", ".css", ".scss", ".json", ".xml", ".yaml", ".yml", ".toml", ".py", ".rs", ".go", ".lua", ".java", ".kt", ".swift"]);
/** Test files (v1.1.6: also used by methods_upgrade.mjs). They draw and name things on purpose, and no player ever sees them. */
export const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.|_)(?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.[a-z0-9]+$/i;
/** The detectors that read text. Only they know old findings, skip test files, and can be answered with "Allow These Exact Files". */
export const TEXT_DETECTORS = Object.freeze(["literal_token_in_globs", "placeholder_wording_scan"]);
/** The rules an upgrade proposes for stand-ins drawn in code (methods_upgrade.mjs). */
const DRAWN_RULES = new Set(["NO-PRIMITIVE-ART", "NO-PLACEHOLDER-WORDS"]);
/** The calls that draw a shape in code, per engine: what such a rule bans (methods_upgrade.mjs), and the only ones an exception for drawn things can answer. */
export const DRAW_CALLS = Object.freeze({
  godot: Object.freeze(["draw_rect", "draw_circle", "draw_polygon", "draw_colored_polygon"]), unity: Object.freeze(["CreatePrimitive", "DrawWireCube", "Debug.DrawLine"]), other: Object.freeze(["DrawDebugBox", "DrawDebugSphere", "draw_rect"]),
});
/** Are all words of this rule known drawing calls or built-in stand-in words? A rule without words of its own only uses the built-in ones. */
const onlyDrawn = (rule) => arr(rule?.detector?.literals).every((t) => { const word = String(t).trim().replace(/\($/, ""); return Object.values(DRAW_CALLS).some((l) => l.includes(word)) || PLACEHOLDER_WORDS.some((w) => w.word === word || w.word.replace(/["']/g, "") === word); });
/**
 * MTH-09: is this a rule about shapes and labels drawn in code? Only then "Allow These Exact Files" can answer it: the rule itself knows the
 * exception, or it is one of the stand-in rules. A ban of any other word in a contract is none, whatever the rule is called, and no click on that
 * button lifts it.
 */
export const allowsDrawn = (rule) => TEXT_DETECTORS.includes(rule?.detector?.id) && (arr(rule.exceptions).some((e) => e.predicateId === "registered_vector_or_hud") || (onlyDrawn(rule) && (rule.detector.id === "placeholder_wording_scan" || DRAWN_RULES.has(rule.id))));
/** Does an exception under MTH-05 answer this rule? Like allowsDrawn(), but an exception the rule keeps for itself does not make foreign words drawn ones. */
export const drawnUnderMth05 = (rule) => allowsDrawn(rule) && onlyDrawn(rule);
/** A call that puts text on the screen. */
const TEXT_DRAW_RE = /\b(?:set_text|add_text|append_text|SetText|draw_string|draw_multiline_string|draw_string_outline|draw_char|fillText|strokeText|drawText|DrawText|DrawString|GUI\.Label)\s*\(/g;
/** Text that is assigned to something the player sees. Never a comparison ("=="). */
const TEXT_SET_RE = /\.(?:text|bbcode_text|textContent|innerText)\s*\+?=(?![=>])/g;
/** A line of a Godot scene that sets a text. */
const SCENE_TEXT_RE = /^\s*(?:[\w/]+\/)?(?:text|bbcode_text)\s*=(?!=)/g;
/** So many lines of one call are read. */
const MAX_CALL_LINES = 60;
/** v1.1.10: so many characters of one file are read in search of shown text. Past that the file is named as not completely checked (LIMIT_KEY). */
const MAX_SHOWN_SCAN = 16 * 1024 * 1024;
/** Words that mark a stand-in. "sure" ones are never written by accident; the others can be ordinary code. drawn: an ordinary noun, so it only counts where it is drawn as a label. */
const PLACEHOLDER_WORDS = Object.freeze([
  { word: "TODO_ART", sure: true }, { word: "TEMP_ART", sure: true }, { word: "DUMMY_ART", sure: true }, { word: "PLACEHOLDER_ART", sure: true }, { word: "STAND_IN", sure: true },
  { word: "\"FOOD\"", sure: true, drawn: true }, { word: "'FOOD'", sure: true, drawn: true }, { word: "\"ITEM\"", sure: false, drawn: true }, { word: "\"SPRITE\"", sure: false, drawn: true }, { word: "PLACEHOLDER", sure: false },
]);
const SERVER_FILES = new Set([...Object.values(EXPORT_FILES), BASELINE_FILE].map((f) => f.toLowerCase()));
/** Predicates that can excuse a detector hit. */
const WAIVING = new Set(["registered_vector_or_hud", "user_approved_greybox", "user_override_unproven"]);

const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
const extOf = (p) => path.posix.extname(slash(p)).toLowerCase();
export const isAssetFile = (p) => ASSET_EXTENSIONS.includes(extOf(p));

/** Absolute path of a project file, or null when it is missing, no plain file, or leads out of the folder. */
function insideFile(root, rel) {
  if (!root || !slash(rel) || path.isAbsolute(rel) || slash(rel).split("/").includes("..")) return null;
  try {
    const abs = path.join(root, rel); const st = fs.lstatSync(abs);
    if (!st.isFile()) return null;
    const back = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(abs));
    return back.startsWith("..") || path.isAbsolute(back) ? null : { abs, size: st.size };
  } catch { return null; }
}
/** The text of a file's bytes, also when an editor saved it as UTF-16 (known by its mark). null = binary, or larger than anything that is read here. */
export function decodeText(buf) {
  if (buf.length > MAX_TEXT_BYTES) return null;
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) { const even = buf.subarray(0, buf.length - (buf.length % 2)); return (buf[0] === 0xff ? even : Buffer.from(even).swap16()).toString("utf16le").replace(/^\ufeff/, ""); }
  return buf.includes(0) ? null : buf.toString("utf8");
}
/** Is this a script, scene or style by its name? Only then "too large" or "locked" says anything: another file may simply be no text. */
const isScript = (rel) => CONSUMER_EXTENSIONS.has(extOf(rel)) || HASH_COMMENTS.has(extOf(rel)) || DASH_COMMENTS.has(extOf(rel));
/** MTH-10: a file that is there, but nobody can say what is in it. Missing and binary are answers; locked and forbidden are none. */
function isBlocked(root, rel) {
  if (!root || !slash(rel) || path.isAbsolute(rel) || slash(rel).split("/").includes("..")) return false;
  try { fs.lstatSync(path.join(root, rel)); fs.realpathSync.native(path.join(root, rel)); return false; } catch (e) { return !["ENOENT", "ENOTDIR", "EINVAL", "ENAMETOOLONG", "ELOOP"].includes(e?.code); }
}
/** failed(): called when a file that should be read could not be. */
function readText(root, rel, { max = MAX_TEXT_BYTES, failed = null } = {}) {
  const f = insideFile(root, rel);
  if (!f) return null;
  if (f.size > max) { if (isScript(rel)) failed?.(); return null; }
  try { return decodeText(fs.readFileSync(f.abs)); } catch { if (isScript(rel)) failed?.(); return null; }
}

const isWordChar = (c) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
/** Position of a literal in a line, as a word of its own ("draw_rect" is not in "redraw_rects"), or -1. */
export function findToken(text, token) {
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
    if ((!isWordChar(token[0]) || !isWordChar(text[at - 1])) && (!isWordChar(token[token.length - 1]) || !isWordChar(text[at + token.length]))) return at;
  }
  return -1;
}
const HASH_COMMENTS = new Set([".gd", ".gdshader", ".py", ".rb", ".sh", ".yaml", ".yml", ".toml", ".ps1"]);
const DASH_COMMENTS = new Set([".lua", ".sql"]);
/**
 * A line that is only a comment cannot draw anything. ("#" starts a comment in some files and a selector in others.) A line inside a block
 * comment starts with "*". v1.1.10: "*(out) = …" and "**out = …" are code of C and C++.
 */
const commentOnly = (l, ext) => /^\s*(?:\/\/|\/\*|\*+(?![\w(*])|<!--)/.test(l) || (HASH_COMMENTS.has(ext) && /^\s*#/.test(l)) || (DASH_COMMENTS.has(ext) && /^\s*--/.test(l));

// ------------------------------------------------------------------------------------------------ code without its comments

const C_LIKE = { line: ["//"], block: ["/*", "*/"] };
const SYNTAX = {
  ".gd": { line: ["#"], triple: true }, ".py": { line: ["#"], triple: true }, ".gdshader": C_LIKE, ".css": { line: [], block: C_LIKE.block }, ".html": { line: [], block: ["<!--", "-->"] }, ".xml": { line: [], block: ["<!--", "-->"] }, ".vue": { line: [], block: ["<!--", "-->"] }, ".svelte": { line: [], block: ["<!--", "-->"] },
  ".lua": { line: ["--"] }, ".sql": { line: ["--"] }, ".tscn": { line: [";"], apart: true }, ".tres": { line: [";"], apart: true }, ".ini": { line: [";", "#"], apart: true },
  ...Object.fromEntries([".rb", ".sh", ".yaml", ".yml", ".toml", ".ps1"].map((e) => [e, { line: ["#"], apart: true }])),
  ...Object.fromEntries([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".go"].map((e) => [e, { ...C_LIKE, tick: true }])), ...Object.fromEntries([".cs", ".cpp", ".cc", ".c", ".h", ".hpp", ".scss", ".rs", ".java", ".kt", ".swift"].map((e) => [e, C_LIKE])),
};
/**
 * The lines of a file without its comments; what stands in quotes is code, also a "#" or "//" in there. A comment or text that never ends hides
 * nothing: when in doubt, the words stay. One pass, linear in the size.
 */
function codeLines(text, ext) {
  const s = SYNTAX[ext];
  if (!s) return text.split(/\r?\n/);
  const out = []; let last = 0; const open = new Set(); const mark = /[\\"'`#/;<]|--/g;
  const endOf = (close, from) => { if (open.has(close)) return -1; const at = text.indexOf(close, from); if (at < 0) open.add(close); return at; };
  for (let m = mark.exec(text); m; m = mark.exec(text)) {
    const i = m.index; const c = m[0];
    if (c === "\\") { mark.lastIndex = i + 2; continue; }
    if (c === '"' || c === "'" || (c === "`" && s.tick)) {
      const three = c.repeat(3);
      if (s.triple && text.startsWith(three, i)) { const end = endOf(three, i + 3); mark.lastIndex = end < 0 ? i + 3 : end + 3; continue; }
      if (c === "`" && open.has(c)) continue;
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === "`" || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
      if (c === "`" && j >= text.length) { open.add(c); continue; }
      mark.lastIndex = Math.min(j, text.length) + (text[j] === c ? 1 : 0);
      continue;
    }
    if (s.line.some((x) => text.startsWith(x, i)) && (!s.apart || i === 0 || /\s/.test(text[i - 1]))) {
      const nl = text.indexOf("\n", i); const end = nl < 0 ? text.length : nl;
      out.push(text.slice(last, i)); last = end; mark.lastIndex = end;
    } else if (s.block && text.startsWith(s.block[0], i)) {
      const end = endOf(s.block[1], i + s.block[0].length);
      if (end < 0) continue;
      out.push(text.slice(last, i), "\n".repeat(text.slice(i, end).split("\n").length - 1)); last = end + s.block[1].length; mark.lastIndex = last;
    }
  }
  out.push(text.slice(last));
  return out.join("").split(/\r?\n/);
}
/** The one line or its parts, each character once: [[from, to]] -> " a b". */
function joinParts(line, parts) {
  let out = ""; let from = 0; let to = -1;
  for (const [a, b] of parts.sort((x, y) => x[0] - y[0])) {
    if (a > to) { if (to > from) out += ` ${line.slice(from, to)}`; from = a; to = b; } else if (b > to) to = b;
  }
  return to > from ? `${out} ${line.slice(from, to)}` : out;
}
/**
 * For every line: the part of it that is put on the screen, by a call up to its closing bracket or by an assignment. "" = none.
 * v1.1.10: a call or assignment inside a part that was already read is not read again, and an assignment ends at its comma. So a script in one
 * long line costs its length, not its square. cut(): the limit was reached, so nobody may call this file clean.
 */
function shownText(code, ext, cut = null) {
  const parts = code.map(() => null); let left = MAX_SHOWN_SCAN;
  let done = { line: -1, col: 0, start: -1, whole: true }; // where the last part ended
  /** From a place on line i to the end of the brackets that are open there. depth 0 = an assignment: it ends with its line, unless brackets or "\" carry on. */
  const take = (i, from, depth) => {
    if (left <= 0) return;
    if ((i < done.line || (i === done.line && from <= done.col)) && (done.whole || done.start === i)) return;
    const isCall = depth > 0; // a call ends at its own bracket; a bracket inside an assigned text ends nothing
    for (let n = 0, at = from, quote = ""; n < MAX_CALL_LINES && i + n < code.length; n++, at = 0) {
      const l = code[i + n]; let j = at;
      for (; j < l.length; j++) {
        const c = l[j];
        if (quote) { if (c === "\\") j++; else if (c === quote) quote = ""; } else if (c === '"' || c === "'" || c === "`") quote = c;
        else if ("([{".includes(c)) depth++;
        else if (")]}".includes(c) && --depth <= 0) { if (depth < 0 || isCall) { j++; break; } }
        else if ((c === ";" || c === ",") && depth <= 0) break;
        if (--left <= 0) { cut?.(); return; }
      }
      if (quote !== "`") quote = "";
      (parts[i + n] ||= []).push([at, Math.min(j, l.length)]);
      const over = depth <= 0 && !(j >= l.length && /[=+\\]$/.test(l.slice(-200).trimEnd()));
      done = { line: i + n, col: j, start: i, whole: over || i + n + 1 >= code.length };
      if (over) return;
    }
  };
  code.forEach((l, i) => { for (const m of l.matchAll(TEXT_DRAW_RE)) take(i, m.index + m[0].length, 1); });
  done = { line: -1, col: 0, start: -1, whole: true };
  const SETS = ext === ".tscn" || ext === ".tres" ? [TEXT_SET_RE, SCENE_TEXT_RE] : [TEXT_SET_RE];
  code.forEach((l, i) => { for (const at of SETS.flatMap((re) => [...l.matchAll(re)].map((m) => m.index + m[0].length)).sort((a, b) => a - b)) take(i, at, 0); });
  return code.map((l, i) => (parts[i] ? joinParts(l, parts[i]) : "")).map((l) => l.replace(/[=!]=\s*(?:"[^"]*"|'[^']*')/g, "").replace(/(?<=[\w)\]])\[\s*(?:"[^"]*"|'[^']*')\s*\]/g, "")); // compared with, or looked up by: nobody reads that word
}

// ------------------------------------------------------------------------------------------------ pictures

/** Size of a JPEG or WebP from its header, or null. */
function headerSize(buf) {
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let p = 2; p + 9 < buf.length;) {
      if (buf[p] !== 0xff) { p++; continue; }
      const m = buf[p + 1];
      if (m === 0xff) { p++; continue; }
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { height: buf.readUInt16BE(p + 5), width: buf.readUInt16BE(p + 7) };
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { p += 2; continue; }
      p += 2 + Math.max(2, buf.readUInt16BE(p + 2));
    }
    return null;
  }
  if (buf.length >= 30 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
    const kind = buf.toString("latin1", 12, 16);
    if (kind === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (kind === "VP8L") { const b = buf.readUInt32LE(21); return { width: 1 + (b & 0x3fff), height: 1 + ((b >>> 14) & 0x3fff) }; }
    if (kind === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/**
 * Is this picture one flat colour, or too small to be real? -> { problem: null | "flat" | "tiny" | "unreadable", sure, detail,
 * width, height }. "sure" is only said of pixels that were really looked at (PNG); everything else is a question to a person.
 */
export function inspectImage(buffer) {
  const no = (problem, sure, detail, size = {}) => ({ problem, sure, detail, width: size.width ?? null, height: size.height ?? null });
  if (!buffer?.length) return no("unreadable", true, "the file is empty");
  let img = null;
  try { img = decodePng(buffer, { expand: true }); } catch { /* another format, or a PNG kind that is not decoded here */ }
  if (img) {
    const flat = [0, 1, 2].every((c) => { let lo = 255; let hi = 0; for (let i = c; i < img.data.length; i += img.channels) { const a = img.channels === 4 ? img.data[i - c + 3] : 255; const v = (img.data[i] * a) / 255; if (v < lo) lo = v; if (v > hi) hi = v; } return hi - lo <= FLAT_SPREAD; })
      && meanAndDeviation(luminance(img)).deviation <= FLAT_SPREAD;
    if (flat && !hasShape(img)) return no("flat", true, `one flat colour (${img.width}x${img.height})`, img);
    if (img.width < TINY_SIDE || img.height < TINY_SIDE) return no("tiny", false, `only ${img.width}x${img.height} pixels`, img);
    return no(null, true, "", img);
  }
  const size = headerSize(buffer) || (buffer.length > 24 && buffer.toString("latin1", 1, 4) === "PNG" ? { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) } : null);
  if (!size?.width || !size?.height) return no("unreadable", false, "its size could not be read");
  if (size.width < TINY_SIDE || size.height < TINY_SIDE) return no("tiny", false, `only ${size.width}x${size.height} pixels`, size);
  if (size.width * size.height >= 64 * 64 && (buffer.length * 8) / (size.width * size.height) < 0.05) return no("flat", false, `almost no picture data for ${size.width}x${size.height} pixels`, size);
  return no(null, false, "", size);
}
/** A one-colour icon on a transparent ground has a shape: that is art, not a flat square. */
function hasShape(img) {
  if (img.channels !== 4) return false;
  let lo = 255; let hi = 0;
  for (let i = 3; i < img.data.length; i += 4) { if (img.data[i] < lo) lo = img.data[i]; if (img.data[i] > hi) hi = img.data[i]; }
  return hi - lo > 32;
}

// ------------------------------------------------------------------------------------------------ detectors

/** Pictures whose content is looked at; the others (.svg, .psd ...) only have to exist and be used. */
export const RASTER = new Set([".png", ".jpg", ".jpeg", ".webp"]);
/** What a finding of a text detector is, wherever it stands: the rule's detail and its line without its spaces. Moving or indenting a line changes nothing. */
const findingId = (detail, line) => crypto.createHash("sha256").update(`${detail}\n${line.replace(/\s+/g, " ").trim()}`).digest("hex").slice(0, 16);
/** (rel, detector, read) -> [{ sure, line, detail, id? }]. One file at a time; every cost is linear in its size. */
const RUN = {
  literal_token_in_globs(rel, d, io) {
    const text = io.text(rel); if (text === null) return [];
    const out = []; const code = codeLines(text, extOf(rel)); // the words are looked for in the code, a finding is known by its whole line
    text.split(/\r?\n/).forEach((l, i) => { if (commentOnly(code[i], extOf(rel))) return; for (const t of arr(d.literals)) if (findToken(code[i], t) >= 0) { out.push({ sure: true, line: i + 1, detail: `uses "${t}"`, id: findingId(`uses "${t}"`, l) }); break; } });
    return out;
  },
  placeholder_wording_scan(rel, d, io) {
    const text = io.text(rel); if (text === null) return [];
    const words = [...PLACEHOLDER_WORDS, ...arr(d.literals).map((word) => ({ word, sure: true }))]; const out = []; const code = codeLines(text, extOf(rel)); const shown = shownText(code, extOf(rel), io.cut);
    text.split(/\r?\n/).forEach((l, i) => {
      const drawn = commentOnly(code[i], extOf(rel)) ? "" : shown[i];
      const w = words.find((x) => findToken(x.drawn ? drawn : l, x.word) >= 0);
      if (w) out.push({ sure: w.sure, line: i + 1, detail: `contains ${w.word}`, id: findingId(`contains ${w.word}`, l) });
    });
    return out;
  },
  flat_or_tiny_image(rel, d, io) {
    if (!RASTER.has(extOf(rel))) return [];
    const buf = io.bytes(rel); if (!buf) return [];
    const r = inspectImage(buf);
    return r.problem ? [{ sure: r.sure, line: null, detail: r.detail }] : [];
  },
  forbidden_file_kind: (rel, d) => (arr(d.extensions).some((e) => String(e).toLowerCase() === extOf(rel)) ? [{ sure: true, line: null, detail: `${extOf(rel)} files are not allowed here` }] : []),
};

/** The active, server-issued grant that excuses this file under this rule, or null. */
export function waiverFor({ contract, rule, file, grants }) {
  return arr(grants).find((g) => {
    if (!WAIVING.has(g.predicateId) || (g.ruleId !== rule.id && g.ruleId !== "MTH-05")) return false;
    if (g.predicateId === "registered_vector_or_hud" && g.ruleId === "MTH-05" && !TEXT_DETECTORS.includes(rule?.detector?.id)) return false; // drawn in code: never a flat picture or a forbidden kind of file
    if (g.predicateId === "registered_vector_or_hud" && g.ruleId === "MTH-05" && rule.id !== "MTH-05" && !onlyDrawn(rule)) return false; // nor a ban of words that draw nothing
    if (arr(g.evidence?.rules).length && !g.evidence.rules.includes(rule.id)) return false; // allowDrawnFiles(): exactly the rules that refused the file
    const s = g.scope || {};
    if (s.pillarId && rule.pillarId && s.pillarId !== rule.pillarId) return false;
    if (matchesAny(file, s.paths)) return true;
    return arr(s.obligationIds).some((id) => arr(arr(contract.obligations).find((o) => o.id === id)?.files).some((f) => slash(f).toLowerCase() === slash(file).toLowerCase()));
  }) || null;
}

/**
 * An unreadable folder is named like a file (MTH-10). Once it can be read again, its files are what has to be looked at. unseen(dir): it still
 * cannot be read, or the limit was reached before it was its turn. Either way it stays open by name.
 */
function filesIn(root, rel, unseen) {
  if (!root || path.isAbsolute(rel) || rel.split("/").includes("..")) return [rel];
  try { if (!fs.lstatSync(path.join(root, rel)).isDirectory()) return [rel]; } catch (e) { if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") unseen(rel); return [rel]; }
  const out = []; const todo = [rel];
  while (todo.length && out.length <= MAX_FILES_CHECKED) {
    const dir = todo.pop();
    try { for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) { if (e.isDirectory()) todo.push(`${dir}/${e.name}`); else if (e.isFile()) out.push(`${dir}/${e.name}`); } } catch { unseen(dir); }
  }
  todo.forEach((dir) => unseen(dir));
  return out;
}
/** Does this rule look at test files on purpose? Only when one of its own globs names them. */
const namesTests = (globs) => arr(globs).some((g) => TEST_FILE_RE.test(slash(g).replace(/\*+/g, "x")));
/**
 * MTH-09: which findings are new? known: the ids that count as old, each as often as it stands there. Nothing known = everything is new.
 * A finding without an id (a picture, a forbidden kind of file) is always new.
 */
function newFindings(found, known) {
  const left = new Map();
  for (const id of arr(known)) left.set(id, (left.get(id) || 0) + 1);
  return found.filter((f) => { const n = f.id ? left.get(f.id) || 0 : 0; if (n) left.set(f.id, n - 1); return !n; });
}

/**
 * Run the contract's detectors over changed files. grants: only what production_gate.mjs evaluateGrants() returned.
 * ownFiles: files of docs/production the server already knows as its own. Exports with the server's own bytes never count.
 * readBefore(rel) (v1.1.6, MTH-09): the text of a file when the job began; null = it did not exist, undefined = not readable. Both make
 * every finding new. allowed: Map of hit key -> the ids an open debt counts as old; it goes before readBefore, so later work cannot wash a
 * debt out. null there = nothing is old. Without both, every finding counts, as before.
 * -> { hits, blocks, flags, waived, inherited, truncated, dropped } (inherited: files whose findings are all old: a note, never a debt.
 * truncated: a limit was reached, and the hit LIMIT_KEY names every file that is still open. dropped: the ones with an unlisted finding) with hit = { key, ruleId, pillarId, detector, tier: "block" | "flag", file, line, detail }
 */
export function runDetectors({ contract, root, files, grants = [], ownFiles = [], readBefore = null, allowed = null }) {
  let blind = false; let large = 0; const failed = () => { blind = true; };
  const io = {
    text: (rel) => { const size = insideFile(root, rel)?.size || 0; if (size > MAX_CONSUMER_BYTES && (large += size) > MAX_LARGE_TEXT_TOTAL && isScript(rel)) { failed(); return null; } return readText(root, rel, { failed }); },
    cut: failed, // MTH-10: a script that was only read in part counts as not seen
    bytes: (rel) => { const f = insideFile(root, rel); if (!f || f.size > MAX_IMAGE_BYTES) return null; try { return fs.readFileSync(f.abs); } catch { failed(); return null; } },
  };
  const hits = []; const waived = []; const inherited = []; const dropped = new Set(); const unread = new Set(); let unclear = 0; const list = [...new Set(arr(files).map(slash).filter(Boolean).flatMap((f) => filesIn(root, f, (dir) => { if (arr(contract?.rules).some((r) => r?.detector)) unread.add(dir); })))];
  for (const rule of arr(contract?.rules)) {
    const d = rule?.detector; const run = d && Object.hasOwn(RUN, d.id) ? RUN[d.id] : null;
    if (!run) continue;
    const reads = TEXT_DETECTORS.includes(d.id); const skipTests = reads && !namesTests(d.globs);
    for (const file of list.slice(0, MAX_FILES_CHECKED)) {
      if (!matchesAny(file, d.globs) || (skipTests && TEST_FILE_RE.test(file))) continue;
      const inside = Boolean(insideFile(root, file)); if (!inside && !isBlocked(root, file)) continue;
      blind = !inside && (isScript(file) || RASTER.has(extOf(file)));
      const byName = d.id === "forbidden_file_kind";
      const found = inside || byName ? run(file, d, io) : [];
      if (blind && !byName && !waiverFor({ contract, rule, file, grants })) unread.add(file); // MTH-10: not seen is not clean
      if (!found.length) continue;
      const key = `${rule.id}|${file.toLowerCase()}`;
      let known = null; // the ids that count as old here
      if (reads && allowed?.has(key)) known = allowed.get(key);
      else if (reads && readBefore) { const text = readBefore(file); known = typeof text === "string" ? run(file, d, { text: () => text }).map((f) => f.id) : []; }
      const fresh = newFindings(found, known);
      if (!fresh.length) { inherited.push({ key, ruleId: rule.id, file, line: found[0].line, detail: found[0].detail, count: found.length }); continue; }
      const g = waiverFor({ contract, rule, file, grants });
      const first = fresh.find((f) => f.sure) || fresh[0];
      const hit = { key, ruleId: rule.id, pillarId: rule.pillarId || null, detector: d.id, tier: first.sure && d.tier !== "flag" ? "block" : "flag", file, line: first.line, detail: first.detail, ...(known ? { allowed: known } : {}) };
      if (g) waived.push({ ...hit, grantId: g.id, predicateId: g.predicateId }); else if (hit.tier === "block" || unclear++ < MAX_HITS) hits.push(hit); else dropped.add(file);
    }
  }
  const rest = [...new Set([...dropped, ...unread, ...list.slice(MAX_FILES_CHECKED)])];
  if (rest.length) hits.push(limitHit(rest));
  // the exported contract is the server's own: a bee that edits it changes nothing, but it must not look as if it did
  // (restored bytes are no edit, and a foreign file that is gone again is none either: both can be settled)
  const policy = list.filter((file) => matchesGlob(file, EXPORT_DIR));
  const own = new Set((policy.length && contract ? [...untouchedExports(root, contract), ...arr(ownFiles)] : []).map((f) => f.toLowerCase()));
  for (const file of policy) if (!own.has(file.toLowerCase()) && (SERVER_FILES.has(file.toLowerCase()) || isServerContractFile(file, root))) hits.push({ key: `MTH-02|${file.toLowerCase()}`, ruleId: "MTH-02", pillarId: null, detector: "policy_files", tier: "block", file, line: null, detail: "only Royal-Swarm writes the production contract" });
  return { hits, blocks: hits.filter((h) => h.tier === "block"), flags: hits.filter((h) => h.tier === "flag"), waived, inherited, truncated: rest.length > 0, dropped: [...dropped] };
}

/** One sentence for the user, or a longer list (max) for the next try of a bee. */
export const describeHits = (hits, max = 6) => arr(hits).slice(0, max).map((h) => `${h.file}${h.line ? `:${h.line}` : ""} ${h.detail} (${h.ruleId})`).join("; ") + (arr(hits).length > max ? `; and ${hits.length - max} more` : "");

/** An exception names each of its files, and never more than this many. */
export const MAX_DRAWN_FILES = 40;
/**
 * v1.1.6 (MTH-09): what "Allow These Exact Files" would cover: the refused files themselves, never a folder or a pattern. null = nothing to
 * allow, too many files to name, or a name (such as "[id]") that no exception can hold, so the button is not even shown. -> { files }
 */
export function drawnScope(blocks) {
  const files = [...new Set(arr(blocks).map((b) => slash(b?.file)).filter(Boolean))];
  if (!files.length || files.length > MAX_DRAWN_FILES) return null;
  return files.every((f) => validateGlob(f).ok && !/[*?]/.test(f) && /[\p{L}\p{N}]/u.test(f)) ? { files } : null;
}

// ------------------------------------------------------------------------------------------------ obligations

const SKIP = new Set([...SCAN_SKIP_DIRS, "library", "temp", ".godot", ".import"]);
/**
 * Which of these names are used by the project's own code, scenes or styles? Bounded; said so when it could not finish.
 * wanted: [{ key, file, names, consumers }]. skip(rel): a file or folder that may not vouch for anything (v2.9.1: the scratch
 * folders, when an upgrade proposes a contract). The gate's own audit passes none, so it looks everywhere.
 */
export function findConsumers(root, wanted, { skip = null } = {}) {
  const exts = [...new Set(wanted.flatMap((w) => w.names.map(extOf)))]; const quick = exts.length > 0 && exts.every(Boolean); // a file without any of the endings names none of the files
  const left = new Map(wanted.map((w) => [w.key, w])); const found = new Map(); let entries = 0; let bytes = 0; let truncated = false;
  const visit = (rel) => {
    if (!left.size || truncated) return;
    let ents; try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (++entries > WALK_MAX_ENTRIES) { truncated = true; return; }
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip?.(r) === true) continue;
      if (e.isDirectory()) { if (!e.name.startsWith(".") && !SKIP.has(e.name.toLowerCase()) && r.toLowerCase() !== EXPORT_DIR) visit(r); continue; }
      if (!e.isFile() || !CONSUMER_EXTENSIONS.has(extOf(e.name))) continue;
      const text = readText(root, r, { max: MAX_CONSUMER_BYTES }); if (text === null) continue;
      bytes += text.length; if (bytes > WALK_MAX_BYTES) { truncated = true; return; }
      const low = text.toLowerCase();
      if (quick && !exts.some((x) => low.includes(x))) continue;
      for (const [key, w] of left) {
        if (r.toLowerCase() === w.file.toLowerCase() || (w.consumers.length && !matchesAny(r, w.consumers))) continue;
        if (!w.names.some((n) => findToken(low, n) >= 0)) continue;
        let code = null;
        const real = text.split(/\r?\n/).some((l, i) => { const say = commentOnly(l, extOf(r)) || /^\s*\*/.test(l) ? (code ||= codeLines(text, extOf(r)))[i] : l; return !commentOnly(say, extOf(r)) && w.names.some((n) => findToken(say.toLowerCase(), n) >= 0); }); // code may follow a comment on the same line
        if (real) { found.set(key, r); left.delete(key); }
      }
    }
  };
  visit("");
  return { found, truncated };
}

/** inspectImage() of a project file. */
export function inspectImageFile(root, rel) {
  const f = insideFile(root, rel); if (!f) return { problem: "unreadable", detail: "it is not on disk" };
  if (f.size > MAX_IMAGE_BYTES) return { problem: "unreadable", detail: "too large to check" };
  try { return inspectImage(fs.readFileSync(f.abs)); } catch { return { problem: "unreadable", detail: "it could not be read" }; }
}

/**
 * What really exists of the assets a contract asks for. delivered: { [obligationId]: { files } } as the server recorded it.
 * An obligation is only "final" when it was declared or delivered as final, every file is on disk, no picture is flat, and the
 * project uses each file. -> [{ id, pillarId, required, declared, state: "final" | "missing" | "placeholder", files, reason }]
 */
export function auditObligations({ contract, root, delivered = {}, pillarId = null }) {
  const list = arr(contract?.obligations).filter((o) => !pillarId || o.pillarId === pillarId).map((o) => {
    const own = Object.hasOwn(delivered || {}, o.id) ? delivered[o.id] : null;
    const files = [...new Set([...arr(o.files), ...arr(own?.files)].map(slash).filter(Boolean))];
    const base = { id: o.id, pillarId: o.pillarId, required: o.required !== false, declared: o.state, files };
    if (o.state !== "final" && !own) return { ...base, state: o.state === "placeholder" ? "placeholder" : "missing", reason: o.state === "placeholder" ? "still a stand-in" : "nothing was delivered yet" };
    if (!files.length) return { ...base, state: "missing", reason: "no file is named" };
    const gone = files.filter((f) => !insideFile(root, f));
    if (gone.length) return { ...base, state: "missing", reason: `not on disk: ${gone.slice(0, 3).join(", ")}` };
    for (const f of files) if (RASTER.has(extOf(f))) {
      const r = inspectImageFile(root, f);
      if ((r.problem === "flat" && r.sure === true) || r.problem === "unreadable") return { ...base, state: "placeholder", reason: `${f}: ${r.detail}` };
    }
    return { ...base, state: "final", reason: null, consumers: arr(o.consumers) };
  });
  const wanted = list.filter((o) => o.state === "final").flatMap((o) => o.files.filter(isAssetFile).map((f) => { const name = path.posix.basename(f).toLowerCase(); return { key: `${o.id}|${f}`, file: f, names: [name, ...(extOf(f) === ".uasset" ? [name.slice(0, -7)] : [])], consumers: o.consumers }; }));
  const { found, truncated } = wanted.length ? findConsumers(root, wanted) : { found: new Map(), truncated: false };
  return list.map(({ consumers: _c, ...o }) => {
    if (o.state !== "final") return o;
    const unused = o.files.filter((f) => isAssetFile(f) && !found.has(`${o.id}|${f}`));
    return unused.length ? { ...o, state: "missing", reason: `no code or scene uses ${unused.slice(0, 3).join(", ")}${truncated ? " (the project is too large to search completely)" : ""}` } : o;
  });
}
