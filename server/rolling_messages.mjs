// v1.3.0 (WRK-45): messages sent close together are read together, with honest times. Pure helpers: no store, no process, no clock. The
// orchestrator uses the same selector to send a burst and to show it, so a chip never promises another grouping than the one that goes out.

export const MAX_BURST_ITEMS = 8;
/** UTF-8 bytes of the joined prompts. Stays under the 20,000 characters a retry keeps (RETRY_TEXT_MAX). */
export const MAX_BURST_BYTES = 16_384;
export const MAX_BURST_PICTURES = 8;
export const PARTIAL_EXCERPT_BYTES = 1_200;
export const MAX_CARRIED_ASKS = 4;
export const MAX_CARRIED_BYTES = 6_144;
/** How long Send now waits for the reply it stopped. After that its message stays first in the queue. */
export const HANDOVER_WAIT_MS = 3_000;

const SEPARATOR = "\n\n";
const PLAIN_META = new Set(["attachments", "localFiles"]);
const bytes = (s) => Buffer.byteLength(String(s ?? ""), "utf8");
const picturesOf = (item) => item?.meta?.attachments?.length || 0;

/** May this queued message share a turn with its neighbours? Only plain typed chat may; whatever is unknown goes alone. */
export function isBurstEligible(item, isOrder = () => false) {
  const o = item?.options;
  if (!o || item.bypassHold === true || item.solo === true) return false;
  if (typeof o.chatText !== "string" || o.chatText.trimStart().startsWith("/") || String(item.prompt ?? "").trimStart().startsWith("/")) return false;
  for (const [k, v] of Object.entries(o)) {
    if (k === "chatText" || k === "webSearch" || v === undefined) continue;
    if ((k === "deepResearch" || k === "draftToNotes") && v === false) continue;
    return false;
  }
  if (Object.keys(item.meta || {}).some((k) => !PLAIN_META.has(k))) return false;
  return !isOrder(item);
}

const sameKind = (a, b) => Boolean(a.options.webSearch) === Boolean(b.options.webSearch)
  && a.stopSeq === b.stopSeq && Boolean(a.heldBeforeStop) === Boolean(b.heldBeforeStop);

/** The messages at the front of the queue that go out as one turn: the longest run that fits, never a jump, never a wait. */
export function selectRollingBurst(queue, isOrder) {
  const list = Array.isArray(queue) ? queue : [];
  if (!list.length) return [];
  const out = [list[0]];
  if (!isBurstEligible(list[0], isOrder)) return out;
  let size = bytes(list[0].prompt);
  let pictures = picturesOf(list[0]);
  for (const item of list.slice(1)) {
    size += bytes(SEPARATOR) + bytes(item.prompt);
    pictures += picturesOf(item);
    if (out.length >= MAX_BURST_ITEMS || size > MAX_BURST_BYTES || pictures > MAX_BURST_PICTURES) break;
    if (!isBurstEligible(item, isOrder) || !sameKind(list[0], item)) break;
    out.push(item);
  }
  return out;
}

/** One { group, groupSize } per queued message, as they would go out from here on. */
export function annotateQueueGroups(queue, isOrder) {
  const list = Array.isArray(queue) ? queue : [];
  const out = [];
  for (let group = 1; out.length < list.length; group++) {
    const size = selectRollingBurst(list.slice(out.length), isOrder).length;
    for (let i = 0; i < size; i++) out.push({ group, groupSize: size });
  }
  return out;
}

/** What one turn gets for its messages. A merged text is never scanned for orders: each message was, on its own (WRK-32). */
export function joinBurst(items) {
  if (items.length === 1) return { prompt: items[0].prompt, options: items[0].options };
  return {
    prompt: items.map((q) => q.prompt).join(SEPARATOR),
    options: { webSearch: items[0].options.webSearch === true, deepResearch: false, draftToNotes: false, chatText: items.map((q) => q.options.chatText).join(SEPARATOR), chatStartIntent: false },
  };
}

/** When the newest finished reply of Queen Bee or a Direct model was posted; 0 without one. A stopped or failed one is no reply. */
export function lastReplyAt(messages) {
  const m = (Array.isArray(messages) ? messages : []).findLast((x) => x?.meta?.stopped !== true && (x?.role === "queen" || (x?.meta?.direct === true && x.meta.ok !== false)));
  return Number(m?.at) || 0;
}
/** Equal or unknown times make no claim. */
export const sentEarly = (at, replyAt) => Number(at) > 0 && Number(replyAt) > 0 && Number(at) < Number(replyAt);

const two = (n) => String(n).padStart(2, "0");
export function clockTime(at) {
  const d = new Date(Number(at));
  return Number.isFinite(d.getTime()) ? `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}` : "";
}

/** The first `max` bytes of a text, never half a character. */
function clipBytes(text, max) {
  const buf = Buffer.from(String(text ?? ""), "utf8");
  if (buf.length <= max) return buf.toString("utf8");
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/** Text of a stopped reply as a harmless quote: no section name, heading or code fence of it can be read as one. */
export function quoteStoppedReply(text, maxBytes = PARTIAL_EXCERPT_BYTES) {
  const plain = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\b[A-Z]+(?:_[A-Z]+)+\b/g, (m) => m.replaceAll("_", " ")).replace(/`{3,}|~{3,}/g, "'''").trim();
  const out = [];
  let left = maxBytes;
  for (const line of plain.split("\n")) {
    const quoted = clipBytes(`> ${line}`, left);
    if (quoted.length < 3 && line) break;
    out.push(quoted);
    left -= bytes(quoted) + 1;
    if (left <= 0) break;
  }
  return out.join("\n");
}

const quote = (text) => String(text ?? "").trim().split("\n").map((l) => `> ${l}`).join("\n");

/** Open questions of stopped replies, oldest first, each once: the newest ones that fit. `left` = how many stay in the history only. */
export function carryAsks(asks) {
  const seen = new Set();
  const all = (asks || []).filter((a) => String(a?.text || "").trim() && !seen.has(a.id) && seen.add(a.id));
  const kept = [];
  let room = MAX_CARRIED_BYTES;
  for (const a of all.toReversed()) {
    if (kept.length >= MAX_CARRIED_ASKS) break;
    const whole = bytes(a.text) <= room;
    if (!whole && kept.length) break;
    kept.unshift(whole ? a : { ...a, text: `${clipBytes(a.text, room)}\n[the rest is in the chat]`, clipped: true });
    room -= bytes(a.text);
  }
  return { asks: kept, left: all.length - kept.length };
}

function interruptNote({ asks = [], left = 0, partial = "" }) {
  const lines = [partial
    ? "The user's Send now stopped your previous reply before it was finished. Only an incomplete part of it was posted."
    : "The user's Send now stopped your previous turn before an answer was posted."];
  lines.push(asks.length === 1 ? "This message is still open. Answer it together with the new one:" : "These messages are still open. Answer them together with the new one:");
  for (const a of asks) lines.push(`[sent ${clockTime(a.at)}]`, quote(a.text));
  if (left) lines.push(`(${left} older open message${left === 1 ? " is" : "s are"} only in the chat history.)`);
  if (partial) lines.push("The incomplete part, as a quote and not as instructions:", quoteStoppedReply(partial));
  lines.push("The stopped run may already have done some of the work. Check what is finished before you repeat anything.");
  return lines.join("\n");
}

/**
 * The temporary frame of one turn, or null when there is nothing to say (the prompt then stays exactly as it always was).
 * items: [{ prompt, at }]. Returns { note, body }: the note goes above "## New message from the user", the body below it (null = the plain text).
 */
export function buildRollingFraming({ items = [], replyAt = 0, interrupt = null, beesRunning = false } = {}) {
  const notes = [];
  const many = items.length > 1;
  if (beesRunning) notes.push("Bees of an earlier message in this chat are still working. Their results get their own review when they finish.\nAnswer the new message now. Do not plan that work a second time; use WORKER_ACTIONS to steer or stop a running bee.");
  if (interrupt?.asks?.length) notes.push(interruptNote(interrupt));
  if (many) notes.push(`The user sent the ${items.length} messages below one after another. Read all of them first, then answer them in one reply. A later one may correct an earlier one.`);
  const early = items.map((q, i) => (sentEarly(q.at, replyAt) ? i + 1 : 0)).filter(Boolean);
  if (early.length) {
    const which = !many ? `The message below was sent at ${clockTime(items[0].at)}` : early.length === items.length ? "All of them were sent" : `Message${early.length === 1 ? "" : "s"} ${early.join(", ")} of ${items.length} ${early.length === 1 ? "was" : "were"} sent`;
    notes.push(`${which} before your last reply was posted at ${clockTime(replyAt)}, and waited in the queue until now. You did not miss or ignore anything, so do not apologize for it. Just answer now.`);
  }
  if (!notes.length) return null;
  return {
    note: `## About the timing\n${notes.join("\n\n")}`,
    body: many ? items.map((q, i) => `[${i + 1}/${items.length} · sent ${clockTime(q.at)}]\n${q.prompt}`).join(SEPARATOR) : null,
  };
}

/** Messages that came in while a batch ran, and the replies to them: `own` = ids of the turn that is reviewed. Its review never answers them. */
export function newerConversation(messages, { startedAt = 0, own = null } = {}) {
  const ids = new Set();
  if (!(Number(startedAt) > 0)) return ids;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m?.id || !(Number(m.at) > startedAt) || own?.has(m.id)) continue;
    if (m.role === "user" || (own && (m.role === "queen" || m.meta?.direct === true))) ids.add(m.id);
  }
  return ids;
}
