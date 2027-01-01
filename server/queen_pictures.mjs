// v2.14.0 (CTX-06): Queen Bee opens at most 8 full-size pictures in one turn. A folder of 135 screenshots once filled her whole
// context window in a single turn. Pictures the user attached to the message are always allowed and never counted.
// The prompt states the limit; the run itself is watched, because a prompt alone does not stop a model from opening more.
import path from "node:path";

export const QUEEN_PICTURE_LIMIT = 8;
const EXT = "png|jpe?g|gif|webp|bmp|tiff?|avif|heic";
const PICTURE_RE = new RegExp(`\\.(?:${EXT})$`, "i");
/** What stands between two names in a text. */
const BETWEEN_RE = /[\s"'`<>|*?()[\]]+/;
const ENDING_RE = new RegExp(`\\.(?:${EXT})(?![\\w.-])`, "gi");
/**
 * Every picture a text names, each up to its last picture ending. v1.1.10: the text is split once and every piece is read once. One pattern
 * for the whole name went back to the start at every letter, so a long text without spaces (Japanese, base64) stopped the server for seconds.
 */
export function listedPictures(text) {
  const out = [];
  for (const piece of String(text ?? "").split(BETWEEN_RE)) {
    let end = 0;
    for (const m of piece.matchAll(ENDING_RE)) if (m.index > 0) end = m.index + m[0].length;
    if (end) out.push(piece.slice(0, end));
  }
  return out;
}
/** Tools that load a file into the model's context. A search or a shell command only names files. */
const OPEN_TOOL_RE = /read|view|open|image/i;

const norm = (p) => String(p || "").trim().replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase();
export const isPicturePath = (p) => typeof p === "string" && PICTURE_RE.test(p.trim()) && !/[*?\n]/.test(p);

/** One rule, stated in every fresh Queen session. */
export const QUEEN_PICTURE_RULE = `PICTURES: open at most ${QUEEN_PICTURE_LIMIT} full-size pictures yourself in one turn; Royal-Swarm ends the run at the next one. Pictures the user attached to this message are always fine and do not count. For more, pick the ${QUEEN_PICTURE_LIMIT} that matter most and dispatch read-only scout bees that look at the rest and report in words.`;

/**
 * The full paths of the pictures attached to the user's current message (saved under <dataDir>/attachments). messageIds (WRK-45): the
 * messages of this turn, which may be several and need not be the newest ones; without them it is the last user message.
 */
export function attachedPicturePaths(messages, dataDir, { messageIds = null } = {}) {
  const users = (Array.isArray(messages) ? messages : []).filter((m) => m?.role === "user");
  const own = messageIds?.length ? users.filter((m) => messageIds.includes(m.id)) : [];
  const list = (own.length ? own : users.slice(-1)).flatMap((m) => (Array.isArray(m.meta?.attachments) ? m.meta.attachments : []));
  return [...new Set(list.map((a) => /^\/api\/attachments\/([\w.-]+)$/.exec(String(a?.url || ""))?.[1]).filter(Boolean))].map((f) => path.join(dataDir || "", "attachments", f));
}

/** Split pictures into the ones the Queen may open and the ones a scout gets. Attached ones always pass, on top of the limit. */
export function planQueenPictures(paths, { attached = [], limit = QUEEN_PICTURE_LIMIT } = {}) {
  const own = new Set(attached.map(norm)); const seen = new Set();
  const out = { attached: [], load: [], handOff: [] };
  for (const p of Array.isArray(paths) ? paths : []) {
    const k = norm(p);
    if (!isPicturePath(p) || seen.has(k)) continue;
    seen.add(k);
    if (own.has(k)) out.attached.push(p); else if (out.load.length < limit) out.load.push(p); else out.handOff.push(p);
  }
  return out;
}

/** The extra lines for a prompt that names more pictures than she may open ("" when it does not). */
export function queenPictureNote(prompt, { attached = [] } = {}) {
  const own = new Set(attached.map((p) => norm(path.basename(p))));
  const listed = listedPictures(prompt).filter((p) => !own.has(norm(path.basename(p.replace(/\\/g, "/")))));
  const { load, handOff } = planQueenPictures(listed);
  if (!handOff.length) return "";
  return `## Picture limit\nThis turn names ${load.length + handOff.length} pictures. Open at most ${QUEEN_PICTURE_LIMIT} of them yourself, hand the other ${handOff.length} to read-only scout bees that report in words, and tell the user that you did.`;
}

/** The note of the second try, after a run was ended because it opened too many. */
export const queenPictureRetryNote = (opened) => `## Picture limit reached\nYour last run was ended because it opened more than ${QUEEN_PICTURE_LIMIT} pictures. Start again. You may open these ${Math.min(opened.length, QUEEN_PICTURE_LIMIT)}, or fewer:\n${opened.slice(0, QUEEN_PICTURE_LIMIT).map((p) => `- ${p}`).join("\n")}\nHand every other picture to read-only scout bees that report in words.`;

/** Watches one Queen run. note(ev) is true exactly once: at the first picture past the limit. A sub-agent's pictures (ev.sub) fill its own context, not hers. */
export function createPictureCounter({ attached = [], limit = QUEEN_PICTURE_LIMIT } = {}) {
  const own = new Set(attached.map(norm)); const seen = new Set(); const opened = [];
  let over = false;
  return {
    note(ev) {
      if (ev?.type !== "tool" || ev.sub === true || !OPEN_TOOL_RE.test(String(ev.name || "")) || !isPicturePath(ev.detail)) return false;
      const k = norm(ev.detail);
      if (own.has(k) || seen.has(k)) return false;
      seen.add(k);
      opened.push(ev.detail.trim());
      if (over || opened.length <= limit) return false;
      over = true;
      return true;
    },
    get over() { return over; },
    opened: () => [...opened],
  };
}
