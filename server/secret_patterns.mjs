// What a password or key looks like: by the name of a file, and by a line of its text. One list for everything that must never pass one on:
// saving to Git, the Diffs tab, councils and reviewers, worker output (WRK-38, HST-17, DAT-16, DAT-17). A leaf: it imports nothing, so every
// module can use it without an import cycle.

const SECRET_NAMES = [
  /^\.env/i, /\.env$/i, /\.(?:pem|key|p12|pfx|ppk|jks|keystore|kdbx)$/i, /^id_(?:rsa|dsa|ecdsa|ed25519)$/i, /^(?:\.netrc|_netrc|\.pypirc|\.git-credentials|\.htpasswd|credentials)$/i,
  /^(?:credentials?|secrets?)\.(?:json|ya?ml|toml|ini|txt|xml)$/i, /^(?:service[-_]?account|client[-_]secret)[^/]*\.json$/i,
];
const SECRET_FOLDERS = /(?:^|\/)\.(?:ssh|aws|gnupg)\//i;
const SECRET_WORD = "(?:api[_-]?key|secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|password|passwd|passphrase|private[_-]?key)";
export const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/;
/**
 * v1.1.11 (DAT-16): "\b" does not see a key right behind a colour code (ESC[32m ends in a letter) or behind the \n, \r and \t of JSON. So those count as
 * the start of a word too, with ESC as the real sign or written out: \u001b, \x1b, \033, \e. The lists of shapes below stay as they are.
 */
const ESC = String.raw`(?:\x1b|\\(?:u001[bB]|x1[bB]|033|e))`;
const CSI = String.raw`${ESC}\[[0-9;:?]{0,16}[A-Za-z]`;
const AFTER_ESCAPE = String.raw`(?<=${CSI}|\\[nrt])`;
export const withTokenBoundaries = (re, flags = "g") => new RegExp(re.source.replace(/^\\b/, () => String.raw`(?:\b|${AFTER_ESCAPE})`).replace(String.raw`(?<![.\w])`, () => String.raw`(?:(?<![.\w])|${AFTER_ESCAPE})`), flags);
/** The end of a text after which a word starts. */
export const ESCAPE_END = new RegExp(String.raw`(?:${CSI}|\\[nrt])$`);
/** The end of a text that may be the first half of such a code. The live stream holds it back: at most ESCAPE_MAX signs. */
export const ESCAPE_HALF = new RegExp(String.raw`(?:${ESC}(?:\[[0-9;:?]{0,16})?|\\(?:u(?:0(?:01?)?)?|x1?|03?)?)$`);
export const ESCAPE_MAX = 24;
/** GitLab, Slack, npm and Hugging Face. Worker output is cleaned with the same shapes (SERVICE_TOKENS_ALL). */
const SERVICE_TOKENS = [
  /\bgl(?:pat|dt|rt|rtr|ptt|cbt|soat|ft|agent|oas|imt|ffct|wt|jsrt|hcat)-[\w-]{20,}(?:\.[0-9a-z]{2}\.[0-9a-z]{7,})?/, /\bxox[abeprs]-[\w-]{10,}/, /\bxapp-\d-[\w-]{10,}/, /\bnpm_[A-Za-z0-9]{36,}/, /\bhf_[A-Za-z0-9]{30,}/,
];
export const SERVICE_TOKENS_ALL = Object.freeze(SERVICE_TOKENS.map((re) => withTokenBoundaries(re)));
/** How such a token starts, in lower case: the live stream holds a half one back. */
export const SERVICE_TOKEN_STARTS = Object.freeze(["glpat-", "gldt-", "glrt-", "glrtr-", "glptt-", "glcbt-", "glsoat-", "glft-", "glagent-", "gloas-", "glimt-", "glffct-", "glwt-", "gljsrt-", "glhcat-", "xoxa-", "xoxb-", "xoxe-", "xoxe.", "xoxp-", "xoxr-", "xoxs-", "xapp-", "npm_", "hf_"]);
/** v1.1.10 (DAT-16): shapes that mean a key wherever they stand, so worker output is cleaned with them too (KEY_SHAPES_ALL). */
const KEY_SHAPES = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, /\b[sr]k_live_[A-Za-z0-9]{16,}/, /\bsk-(?=[\w-]{0,200}[A-Z])(?=[\w-]{0,200}\d)[\w-]{20,}/, /\beyJ[\w-]{10,1024}\.eyJ[\w-]{10,}\.[\w-]{10,}/,
];
/**
 * What scrubWorkerText() replaces, with what. An address keeps its user name and an npm line its name: only the password goes. Narrower than
 * the check before saving to Git: "_auth = x" of ordinary code stays, and so does "password: ..." of YAML and prose (a known limit).
 */
export const KEY_SHAPES_ALL = Object.freeze([
  ...KEY_SHAPES.map((re) => [withTokenBoundaries(re), "[redacted]"]),
  [/(:\/\/[^\s/:@"'<>${}]+:)(?=[^\s/@"'<>]*\d)[^\s/@"'<>${}]{8,}(?=@)/g, "$1[redacted]"],
  [withTokenBoundaries(/(?<![.\w])(_auth(?:Token)?(?:=|\s{0,8}=\s{0,8}(?=["']?[^\s"']{0,400}\d))["']?)(?!\$)(?![^\s"']{0,400}\()[^\s"']{8,}/), "$1[redacted]"],
]);
/** How they start, in lower case: the live stream holds a half one back. */
export const KEY_SHAPE_STARTS = Object.freeze(["akia", "asia", "sk_live_", "rk_live_", "eyj", "_auth"]);
export const SECRET_TEXT = [
  PRIVATE_KEY, ...KEY_SHAPES, /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bgithub_pat_\w{40,}/, /\bAIza[\w-]{35}/, ...SERVICE_TOKENS,
  /\b_auth(?:Token)?\s*=\s*(?!\$)\S{8,}/, /\bBearer\s+(?=[\w.~+/-]*\d)[\w.~+/-]{24,}/, /:\/\/[^\s/:@"'<>${}]+:(?=[^\s/@"'<>]*\d)[^\s/@"'<>${}]{8,}@/,
];
const SECRET_TEXT_ANYWHERE = SECRET_TEXT.map((re) => withTokenBoundaries(re, ""));

// ==== A private key is many lines, so it is taken out as a whole (v1.1.10, DAT-16) ====
const KEY_BEGIN = /-{0,5}BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/;
/** The end of a text that may be the first half of such a line. */
const KEY_BEGIN_HALF = /(?:-{1,5}|-{0,5}(?:B|BE|BEG|BEGI|BEGIN(?: [A-Z0-9 ]{0,60}-{0,4})?))$/;
const KEY_END = /-----END [^-\r\n]{0,80}-----/;
const KEY_BREAK = /\r?\n|(?:\\{1,4}r)?\\{1,4}n/; // a real line end, or the "\n" of JSON and .env files
const KEY_LINE_MAX = 4096;
const KEY_HEAD = "(?:Version|Comment|Proc-Type|DEK-Info|Hash|MessageID|Charset): ";
/**
 * Quotes, commas, line numbers and signs of a difference around a line of the key are no text of their own.
 * v1.2.1: a line number goes before a head line and an empty line ("4\u2192", "4 |") of the key too.
 */
const KEY_EDGES = new RegExp(String.raw`^(?:[\s"'\x60+,;()[\]>|.-]|\d{1,6}(?=[\s:|\u2192]+(?:[\w+/]{16}|${KEY_HEAD}))|\d{1,6}\s{0,8}[:|\u2192](?=\s*$)|[:\u2192](?=\s*(?:[\w+/]{16}|${KEY_HEAD})))+`);
const KEY_HEAD_LINE = new RegExp(`^${KEY_HEAD}`);
const KEY_TAIL = " \t\r\n\v\f\u00a0\"'`+,;()[]\\";
const COLOUR = new RegExp(CSI, "g");
const bare = (line) => {
  const t = line.replace(COLOUR, "").replace(KEY_EDGES, "");
  let n = t.length;
  while (n > 0 && KEY_TAIL.includes(t[n - 1])) n--; // counted from the end: a pattern for this takes far too long on a line of many spaces
  return t.slice(0, n);
};
const plainKeyLine = (line) => {
  const t = bare(line);
  return /^[A-Za-z0-9+/=]*$/.test(t) || (/^[A-Za-z0-9+/= ]+$/.test(t) && /[A-Za-z0-9+/=]{32}/.test(t)) || KEY_HEAD_LINE.test(t);
};
/** v1.1.11: what tools put before each line. Every pattern is bounded and reads from one place only. */
const LINE_PREFIXES = [
  new RegExp(String.raw`(?:${CSI}|[ \t]|\\{1,4}t){1,64}`, "y"), // colours and spaces
  /\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:[.,]\d{1,9})?)?(?:Z|[+-]\d\d:?\d\d)?\]?/y, /\[?\d\d:\d\d:\d\d(?:[.,]\d{1,9})?\]?/y, // the time
  /[\w./-]{1,128}[ \t]{0,64}\|/y, // "web-1  | " of containers
  /[^\s:]{1,128}?-\d{1,9}-/y, /(?:[A-Za-z]:(?=[\\/]))?[^\s:]{1,128}:(?:\d{1,9}:)?/y, // "key.pem-12-", "key.pem:12:" and "key.pem:" of a search
];
/** Where the line goes on after each prefix. The nearest places come first, so "Proc-Type:" of a key's head is not taken for one more file name. */
function prefixEnds(line) {
  const ends = [];
  for (let at = 0; ends.length < 12;) {
    const from = at;
    for (const re of LINE_PREFIXES) { re.lastIndex = at; const m = re.exec(line); if (m) { at += m[0].length; break; } }
    if (at === from) break;
    ends.push(at);
  }
  return ends;
}
/**
 * Takes private keys out of a text that arrives in pieces of any size: "[redacted]" stands for the key, from its first line to its last. A key
 * that never ends is taken out as far as its lines look like one, so words behind a mere mention of the first line stay. Between two pieces it
 * keeps at most one started line, never what it took out.
 */
export function createKeyBlockFilter() {
  let held = ""; let inKey = false; let gap = ""; let midLine = false; let before = ""; // before: the last signs that went out
  let prefixed = false; // a line of this key had a name or a time before it
  /** Behind a prefix a short word proves nothing ("error: failed"): the first such line must be a long one, or a head line of the key. */
  const keyLine = (line) => {
    if (plainKeyLine(line)) return true;
    if (!prefixEnds(line).some((at) => { const rest = line.slice(at); return plainKeyLine(rest) && (prefixed || /[A-Za-z0-9+/=]{16}|: /.test(bare(rest))); })) return false;
    prefixed = true;
    return true;
  };
  /** The line is ordinary text again: out goes the line end before it, and from `rest` on, its last part, everything is read as usual. */
  const leave = (line) => { const rest = ordinary(line); const out = gap; held = held.slice(line.length - rest.length); inKey = false; gap = ""; midLine = false; return out; };
  const ordinary = (line) => {
    if (midLine) return line.replace(/^[A-Za-z0-9+/=]+/, "");
    for (const from of [line, line.slice(prefixEnds(line).at(-1) ?? 0)]) { const rest = from.replace(/^[\s\d"'`+,;()>|:.\u2192-]*[A-Za-z0-9+/=]{16,}/, ""); if (rest !== from) return rest; }
    return line;
  };
  const wentOut = (out) => { before = (before + out).slice(-ESCAPE_MAX); return out; };
  /** Did a letter go out last? The end of a colour code or of a written line end is none. */
  const inWord = () => /\w$/.test(before) && !ESCAPE_END.test(before);
  const run = (last) => {
    let out = "";
    for (;;) {
      if (!inKey) {
        const m = KEY_BEGIN.exec(held);
        if (!m) {
          const half = last ? null : KEY_BEGIN_HALF.exec(held.slice(-90));
          const cut = half ? held.length - half[0].length : held.length;
          out += held.slice(0, cut); held = held.slice(cut);
          return out;
        }
        out += `${held.slice(0, m.index)}[redacted]`; held = held.slice(m.index + m[0].length); inKey = true; gap = ""; midLine = false; prefixed = false;
      }
      const br = KEY_BREAK.exec(held);
      const open = !br && !last; // the line may still go on
      const line = br ? held.slice(0, br.index) : held;
      const end = KEY_END.exec(line);
      if (end) { held = held.slice(end.index + end[0].length); inKey = false; gap = ""; continue; }
      if (open) {
        if (held.length <= KEY_LINE_MAX) return out;
        if (!keyLine(midLine ? held.replace(/^[A-Za-z0-9+/=]+/, "") : held)) { out += leave(held); continue; }
        held = held.slice(-128); midLine = true; // still the same line of the key: only its end is needed, to see where it stops
        return out;
      }
      if (!keyLine(line)) { out += leave(line); continue; }
      if (!br) { held = ""; inKey = false; gap = ""; midLine = false; return out; }
      gap = br[0]; midLine = false; held = held.slice(br.index + br[0].length);
    }
  };
  return {
    push(text) { held += text; return wentOut(run(false)); },
    end() { return wentOut(run(true)); },
    /** Before something that is no text: the dashes of "well-" and the B of "DB" go out, a half first line and an open key stay. */
    get open() { return inKey || /-B|BEG/.test(held) || (/^(?:-|BE?$)/.test(held) && !inWord()); },
    get size() { return held.length; },
  };
}
export function maskKeyBlocks(text) {
  if (!KEY_BEGIN.test(text)) return text;
  const f = createKeyBlockFilter();
  return f.push(text) + f.end();
}
const PLACEHOLDER = /example|placeholder|changeme|your[-_]|xxxx|<|\$\{|process\.env/i;
const SECRET_PAIRS = [new RegExp(`${SECRET_WORD}\\w{0,128}["']?\\s*[:=]\\s*["']([^"'\\s]{12,})["']`, "gi"), new RegExp(`^[ \\t]*[\\w.-]{0,128}${SECRET_WORD}[\\w.-]{0,128}[ \\t]*=[ \\t]*([\\w+/=-]{16,})[ \\t]*\\r?$`, "gim")];
// "password: value" of YAML and notes, with or without quotes around the value. Only a key that ENDS in a secret word counts (not secretName or password_file), and the
// value must be one word that mixes letters with digits or signs. In source code an unquoted value is a type or a call, never a secret.
const YAML_PAIR = /^[ \t]*(?:-[ \t]+)?["']?[\w.-]{0,128}?(password|passwd|passphrase|api[_-]?key|secret|(?:access|auth|refresh)[_-]?token|private[_-]?key|(?:secret|access)[_-]?(?:access[_-]?)?key(?:[_-]?base)?)["']?[ \t]*:[ \t]+(?:"([^\s"]{6,})"[ \t]*,?|'([^\s']{6,})'[ \t]*,?|([^\s"'#]\S{5,}))[ \t]*(?:#.*)?\r?$/gim;
const SOURCE_CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|pyi?|go|rs|java|kts?|scala|groovy|swift|dart|cs|fsx?|vb|c|cc|cpp|cxx|h|hh|hpp|mm?|php|rb|lua|gd|gdshader|shader|hlsl|glsl|wgsl|graphqls?|gql|proto|prisma|sql|css|scss|sass|less|r|jl|exs?|erl|hs|mli?|clj|sol|zig|nim|pas)$/i;
/** Only without quotes: code, dotted identifiers, YAML tags and anchors, variables. In quotes a "!", a "*", a "." or a bracket is part of the password itself. */
const BARE_SYNTAX = [/[,;({[]$|[(){}]|=>|::|\[\]/, /^(?:[!*|>]|&\w|\$\{?[a-z_]|%\w+%?$)/i, /^[a-z_$][\w$]*(?:\??\.[a-z_$][\w$]*)+$/i];
/** In quotes: the whole value is one variable or template. */
const QUOTED_VARIABLE = [/^(?:\$\w+|\$?\{[^{}]*\}|\$\([^()]*\)|%\w+%?)$/, /\{\{|\}\}/];
const NOT_A_VALUE = [
  /^(?:https?:|\.{0,2}[\\/]|~[\\/]|[a-z]:[\\/])|\.(?:pem|key|crt|cer|txt|json|ya?ml|env|p12|pfx)$/i, // where the secret is, not the secret
  /^(?:u?int|float|double|bytes?|n?varchar2?|n?char|string|sha|md|base|utf|rsa|ed|aes|argon|bcrypt|scrypt|pbkdf)[-_]?\d+\w{0,2}$/i, // types and methods
];
const NAME_LIKE = /^[a-z]+(?:[-_.](?:[a-z]+|v?\d{1,4}))+$/i; // my-app-secret-2, OPENAI_KEY_V2: the name of a secret
function yamlSecret([, key, double, single, bare]) {
  const value = double ?? single ?? bare;
  if (PLACEHOLDER.test(value) || [...(bare === undefined ? QUOTED_VARIABLE : BARE_SYNTAX), ...NOT_A_VALUE].some((re) => re.test(value)) || !/[a-z]/i.test(value)) return false;
  if (/^pass/i.test(key)) return /\d|[@#$%^&*+=~]|!(?=.)/.test(value);
  return value.length >= 12 && /\d/.test(value) && !NAME_LIKE.test(value);
}

export function secretName(rel) {
  const p = String(rel || "").replace(/\\/g, "/");
  return SECRET_FOLDERS.test(`${p}`) || SECRET_NAMES.some((re) => re.test(p.split("/").pop() || ""));
}
export const isSourceCode = (file) => SOURCE_CODE.test(String(file || ""));
/** code: the text is source code, where "password: string" is a type and an unquoted value is never the secret itself. */
export function secretText(text, { code = false } = {}) {
  if (SECRET_TEXT_ANYWHERE.some((re) => re.test(text))) return true;
  if (!code) for (const m of text.matchAll(YAML_PAIR)) if (yamlSecret(m)) return true;
  return SECRET_PAIRS.some((re) => [...text.matchAll(re)].some((m) => /\d/.test(m[1]) && /[a-z]/i.test(m[1]) && !PLACEHOLDER.test(m[1])));
}
