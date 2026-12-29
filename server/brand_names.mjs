// v1.1.9 (DAT-19): the one place that knows two generations of this product's names. The app writes and sends the new name;
// the old one is still read, so a shell from before the rename can start this server and the other way round.
// Imports nothing.

/** Header of the local access token: the name every caller uses now, and the one of a shell from before v1.1.9. */
export const TOKEN_HEADER = "x-royalswarm-token";
export const LEGACY_TOKEN_HEADER = "x-hivemind-token";
/** What bees sent before v1.1.9. No route takes these any more; the desktop-only ones still name them to refuse them. */
export const LEGACY_BEE_HEADERS = Object.freeze(["x-hivemind-browser-token", "x-hivemind-local-image-token"]);
const NEW_PREFIX = "ROYALSWARM_";
const OLD_PREFIX = "HIVEMIND_";

const filled = (v) => typeof v === "string" && v.trim() !== "";

/** Both spellings of one environment variable, new name first. */
export const brandEnvNames = (name) => [`${NEW_PREFIX}${name}`, `${OLD_PREFIX}${name}`];

/** The value of ROYALSWARM_<name>, else of HIVEMIND_<name>. An empty or blank value counts as not set. undefined = neither. */
export function brandEnv(env, name) {
  return brandEnvNames(name).map((n) => env?.[n]).find(filled);
}

/** { NAME: value } -> { ROYALSWARM_NAME: value, HIVEMIND_NAME: value } for a program that may know only one of the two names. */
export const bothBrandEnv = (values) => Object.fromEntries(Object.entries(values).flatMap(([name, value]) => brandEnvNames(name).map((n) => [n, value])));

/** Remove both spellings from an environment object. */
export function dropBrandEnv(env, ...names) {
  for (const n of names.flatMap(brandEnvNames)) delete env[n];
  return env;
}

/**
 * The access token in the headers of a request, or null when it sends neither header. Either one will do, but two different values
 * never pass, whichever of them is right: the answer is then "", which matches no token.
 */
export function windowToken(req) {
  const sent = [TOKEN_HEADER, LEGACY_TOKEN_HEADER].map((h) => req?.headers?.[h]).filter((v) => v !== undefined);
  if (!sent.length) return null;
  return sent.every((v) => typeof v === "string" && v === sent[0]) ? sent[0] : "";
}
