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
/** GitLab, Slack, npm and Hugging Face. Worker output is cleaned with the same shapes (SERVICE_TOKENS_ALL). */
const SERVICE_TOKENS = [
  /\bgl(?:pat|dt|rt|rtr|ptt|cbt|soat|ft|agent|oas|imt|ffct|wt|jsrt|hcat)-[\w-]{20,}(?:\.[0-9a-z]{2}\.[0-9a-z]{7,})?/, /\bxox[abeprs]-[\w-]{10,}/, /\bxapp-\d-[\w-]{10,}/, /\bnpm_[A-Za-z0-9]{36,}/, /\bhf_[A-Za-z0-9]{30,}/,
];
export const SERVICE_TOKENS_ALL = Object.freeze(SERVICE_TOKENS.map((re) => new RegExp(re.source, "g")));
/** How such a token starts, in lower case: the live stream holds a half one back. */
export const SERVICE_TOKEN_STARTS = Object.freeze(["glpat-", "gldt-", "glrt-", "glrtr-", "glptt-", "glcbt-", "glsoat-", "glft-", "glagent-", "gloas-", "glimt-", "glffct-", "glwt-", "gljsrt-", "glhcat-", "xoxa-", "xoxb-", "xoxe-", "xoxe.", "xoxp-", "xoxr-", "xoxs-", "xapp-", "npm_", "hf_"]);
export const SECRET_TEXT = [
  PRIVATE_KEY, /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bgithub_pat_\w{40,}/,
  /\bsk-(?=[\w-]*[A-Z])(?=[\w-]*\d)[\w-]{20,}/, /\b[sr]k_live_[A-Za-z0-9]{16,}/, /\bAIza[\w-]{35}/, ...SERVICE_TOKENS,
  /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/, /\b_auth(?:Token)?\s*=\s*(?!\$)\S{8,}/, /\bBearer\s+(?=[\w.~+/-]*\d)[\w.~+/-]{24,}/, /:\/\/[^\s/:@"'<>${}]+:(?=[^\s/@"'<>]*\d)[^\s/@"'<>${}]{8,}@/,
];
const PLACEHOLDER = /example|placeholder|changeme|your[-_]|xxxx|<|\$\{|process\.env/i;
const SECRET_PAIRS = [new RegExp(`${SECRET_WORD}\\w*["']?\\s*[:=]\\s*["']([^"'\\s]{12,})["']`, "gi"), new RegExp(`^[ \\t]*[\\w.-]*${SECRET_WORD}[\\w.-]*[ \\t]*=[ \\t]*([\\w+/=-]{16,})[ \\t]*\\r?$`, "gim")];
// "password: value" of YAML and notes, with or without quotes around the value. Only a key that ENDS in a secret word counts (not secretName or password_file), and the
// value must be one word that mixes letters with digits or signs. In source code an unquoted value is a type or a call, never a secret.
const YAML_PAIR = /^[ \t]*(?:-[ \t]+)?["']?[\w.-]*?(password|passwd|passphrase|api[_-]?key|secret|(?:access|auth|refresh)[_-]?token|private[_-]?key|(?:secret|access)[_-]?(?:access[_-]?)?key(?:[_-]?base)?)["']?[ \t]*:[ \t]+(?:"([^\s"]{6,})"[ \t]*,?|'([^\s']{6,})'[ \t]*,?|([^\s"'#]\S{5,}))[ \t]*(?:#.*)?\r?$/gim;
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
  if (SECRET_TEXT.some((re) => re.test(text))) return true;
  if (!code) for (const m of text.matchAll(YAML_PAIR)) if (yamlSecret(m)) return true;
  return SECRET_PAIRS.some((re) => [...text.matchAll(re)].some((m) => /\d/.test(m[1]) && /[a-z]/i.test(m[1]) && !PLACEHOLDER.test(m[1])));
}
