// v1.1.4 (TEL-02, MNU-18): what Model Controls say about a login that ended or soon ends, and the one priority number of a
// visible card. Pure strings and numbers; web/app.js owns the DOM and the click ([data-open-signin]).
import { esc } from "./api.js";

const HOUR = 3600e3;
/** A login end date is shown amber from 7 days before it, and red from 48 hours before it. */
export const LOGIN_WARN_MS = 7 * 24 * HOUR;
export const LOGIN_URGENT_MS = 48 * HOUR;

/** Is this provider's card on screen? The only place that decides it: for the two sections, the numbers and the drag order. */
export const isVisibleModel = (p) => Boolean(p) && (p.available || p.usage?.weeklyPct != null) && !p.needsApiKey && !p.needsSignIn;
/** Provider id -> its place among the visible cards, over both sections, in routing order. Hidden seats leave no gap. */
export const visibleRanks = (providers) => new Map((Array.isArray(providers) ? providers : []).filter(isVisibleModel).map((p, i) => [p.id, i + 1]));
export const RANK_TIP = "One routing order for all sections: when several models fit a task, the lowest number is tried first. BURN, SAVE and quota still count. Drag a card to change it.";

/** The seats whose login was lost (server flag signedOut), as { cli, names } per CLI. A CLI nobody ever signed in to is not here. */
export function signedOutSeats(providers, nameOf = (id) => id) {
  const out = new Map();
  for (const p of Array.isArray(providers) ? providers : []) {
    if (p?.signedOut !== true || p.needsSignIn !== true || p.enabled === false || !p.cli) continue;
    out.set(p.cli, [...(out.get(p.cli) || []), nameOf(p.id)]);
  }
  return [...out].map(([cli, names]) => ({ cli, names }));
}
/** The red strip on top of Model Controls: one line and one Sign in button per CLI. */
export const signedOutStripHtml = (providers, nameOf) => signedOutSeats(providers, nameOf).map(({ cli, names }) => `<div class="models-signout" role="alert" data-signed-out="${esc(cli)}"><span class="models-signout-txt" data-tip="${esc(`${names.join(" & ")}: this login ended. No work is sent there until you sign in again.`)}">${esc(names.join(" & "))} signed out</span><button type="button" class="models-signout-btn" data-open-signin="${esc(cli)}">Sign in</button></div>`).join("");

/** "5d", "31h" or "under 1h" until `at`. */
export function loginLeft(at, now = Date.now()) {
  const ms = Number(at) - now;
  if (ms < HOUR) return "under 1h";
  return ms > LOGIN_URGENT_MS ? `${Math.floor(ms / (24 * HOUR))}d` : `${Math.floor(ms / HOUR)}h`;
}
/** The badge on a card whose login ends soon; "" when it ends later or no end date is known. */
export function loginBadgeHtml(p, now = Date.now()) {
  const at = Number(p?.authExpiresAt);
  if (!Number.isFinite(at) || at <= now || at - now > LOGIN_WARN_MS || !p.cli) return "";
  const urgent = at - now <= LOGIN_URGENT_MS; const left = loginLeft(at, now);
  return `<button type="button" class="mc-login ${urgent ? "bad" : "warn"}" data-open-signin="${esc(p.cli)}" data-tip="${esc(`This login ends ${new Date(at).toLocaleString()}. Sign in again now and running work is never cut off.`)}"><span class="mc-login-l">Login ends in </span>${esc(left)}${urgent ? `<span class="mc-login-l"> · Sign in</span>` : ""}</button>`;
}
