// v1.1.4 (TEL-02): which CLIs are signed out right now. One answer for discovery, routing, the Studio and the UI:
//   runtime failures ("not signed in" said by a CLI itself) + a Claude login that is positively over.
// Pure bookkeeping on top of claude_oauth_usage.mjs (which never hands out a token). Nothing here starts a CLI.
import { claudeLoginOver, claudeLoginValid } from "./claude_oauth_usage.mjs";

const TOKEN_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

/**
 * failed = the server's Set of CLIs that failed at runtime (shared, so every reader sees one list) · watch = createClaudeLoginWatch()
 * apiKeyMode() = Claude really runs on an API key (a key that is only set on this PC is taken away from the CLI, so it proves nothing)
 * pooled() = how many Claude accounts are pooled: with two or more the default login is not the one in use
 * onCleared(cli) = a failure was taken back because a newer login arrived.
 */
export function createSignInState({ failed = new Set(), watch, env = {}, apiKeyMode = () => false, pooled = () => 0, now = Date.now, onCleared = () => {} } = {}) {
  const failedAt = new Map();
  const has = (k) => typeof env?.[k] === "string" && env[k].trim() !== "";
  const exempt = () => TOKEN_ENV.some(has) || apiKeyMode() === true || pooled() >= 2;
  const over = (login) => !exempt() && claudeLoginOver(login);

  /** The CLIs that are signed out at this moment (a new Set). A login newer than the failure, and good, takes the failure back. */
  function signedOut() {
    const { login, changedAt } = watch.peek();
    // With pooled accounts, an API key or a token in the environment this file is not the login that failed, so it proves nothing.
    if (!exempt() && failed.has("claude") && failedAt.has("claude") && changedAt > failedAt.get("claude") && claudeLoginValid(login, now())) {
      failed.delete("claude"); failedAt.delete("claude");
      try { onCleared("claude"); } catch { /* the next read is right anyway */ }
    }
    const out = new Set(failed);
    if (over(login)) out.add("claude");
    return out;
  }
  /**
   * May a failure be forgotten? Only Claude's login can be looked at; any other CLI is simply tried again.
   * afterSignIn = its sign-in window closed: a login file that is still the old one means nobody signed in.
   */
  function mayForget(cli, { afterSignIn = false } = {}) {
    if (cli !== "claude") return true;
    const { login, changedAt } = watch.peek();
    if (!login || exempt()) return true; // nothing readable proves nothing: let the CLI answer
    if (!claudeLoginValid(login, now())) return false;
    return !afterSignIn || !failedAt.has("claude") || changedAt > failedAt.get("claude");
  }
  /** When the Claude login ends (ms), or null: unknown, already over, or not the login in use. */
  function claudeExpiresAt() {
    if (exempt()) return null;
    const { login } = watch.peek();
    return login && !claudeLoginOver(login) ? login.loginExpiresAt : null;
  }
  /** A discovery result with today's sign-in state on it. The same object when there is nothing to change. */
  function overlay(disc) {
    if (!disc?.providers) return disc;
    const out = signedOut(); const expires = claudeExpiresAt();
    let providers = null;
    for (const [id, p] of Object.entries(disc.providers)) {
      // signedOut = this login was lost (it failed or ended); needsSignIn alone also covers a CLI nobody signed in to yet
      const gone = Boolean(p?.cli && out.has(p.cli) && p.installed === true);
      const ends = p?.cli === "claude" && expires && !out.has("claude") ? expires : null;
      if ((p?.signedOut === true) === gone && (!gone || p.needsSignIn === true) && (p?.authExpiresAt ?? null) === ends) continue;
      providers ||= { ...disc.providers };
      providers[id] = { ...p, authExpiresAt: ends, signedOut: gone, ...(gone ? { signedIn: false, needsSignIn: true, available: false, discovery: "needs_sign_in" } : {}) };
    }
    return providers ? { ...disc, providers } : disc;
  }
  return {
    signedOut, mayForget, claudeExpiresAt, overlay,
    note(cli) { failedAt.set(cli, now()); },
    /** Drops the times of failures that are no longer in the set. */
    settle() { for (const cli of [...failedAt.keys()]) if (!failed.has(cli)) failedAt.delete(cli); },
    refresh: () => watch.refresh(),
    /** true = a scan made with `used` still fits. A CLI that signed in since then needs a new scan, not just a new flag. */
    fits: (used) => sameSet(used, signedOut()),
  };
}
