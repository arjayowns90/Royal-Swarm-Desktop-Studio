// v1.1.4 (HST-26): the workers' reports as their Lead reads them. Every report arrives whole when it fits. The space of one review
// is shared: what a short report leaves over goes to the long ones. A report that is still too long keeps its beginning and its end,
// says so in plain numbers, and is saved whole in a file of this job for a Lead that can open it.
//
// Does NOT own: reading or saving chat messages (studio.mjs). Nothing in here starts work.
import fs from "node:fs";
import path from "node:path";

/** Characters of worker reports in one review. */
export const REVIEW_REPORT_CHARS = 24_000;
/** agy gets no folder outside the project (it takes no readOnlyDirs), so it never gets a file path and reads more here instead. */
export const REVIEW_REPORT_CHARS_INLINE = 48_000;
/** Only these CLIs can open a file of the job's report folder in a read-only run. */
const FILE_READERS = Object.freeze(["claude", "codex"]);
export const REPORTS_DIR = "studio_reports";
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** The clip mark needs room of its own, and a report is never cut to nothing. */
const MIN_SHARE = 400;

export const reportRules = (runner) => ({ budget: runner === "agy" ? REVIEW_REPORT_CHARS_INLINE : REVIEW_REPORT_CHARS, files: FILE_READERS.includes(runner) });

/** How many characters each report may use: equal shares, and what one does not need goes to the others. */
export function shareBudget(lengths, budget) {
  const share = lengths.map(() => 0);
  let left = Math.max(0, budget);
  let open = lengths.map((_, i) => i);
  while (open.length) {
    const each = Math.floor(left / open.length);
    const fits = open.filter((i) => lengths[i] <= each);
    if (!fits.length) { for (const i of open) share[i] = Math.max(MIN_SHARE, each); break; }
    for (const i of fits) { share[i] = lengths[i]; left -= lengths[i]; }
    open = open.filter((i) => !fits.includes(i));
  }
  return share;
}

/** Head and tail of a text with a mark between them. Whole when it fits. -> { text, clipped } */
export function clipReport(text, max, { file = null } = {}) {
  const s = String(text ?? "");
  if (s.length <= max) return { text: s, clipped: false };
  const mark = (n) => `\n[Truncated at ${n}/${s.length} chars]${file ? ` The whole report: ${file}` : ""}\n`;
  const room = Math.max(80, max - mark(s.length).length);
  const head = Math.ceil(room * 0.6);
  return { text: `${s.slice(0, head).trimEnd()}${mark(room)}${s.slice(s.length - (room - head)).trimStart()}`, clipped: true };
}

const bytes = (s) => Buffer.byteLength(s, "utf8");
const oneLine = (s, max) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1).toWellFormed().replace(/\ufffd$/, "")}…` : t; };
/** Characters of one note in the review, from the most to the least the notes are cut down to before any of them is left out. */
const NOTE_CHARS = Object.freeze([700, 400, 200, 120]);
/**
 * HST-33: the notes section of Queen Bee's review in at most `room` bytes, the newest notes first in line. Shortened and missing notes are
 * always told. "" = there are no notes. Only the line that says so is left when there is no room at all.
 */
export function fitNotes(notes, { room = Infinity, most = 30 } = {}) {
  if (!notes.length) return "";
  const text = (list, chars) => {
    const gone = notes.length - list.length; const cut = list.some((n) => oneLine(n, chars) !== oneLine(n, NOTE_CHARS[0]));
    return ["\n## Notes", ...list.map((n) => `- ${oneLine(n, chars)}`), ...(cut ? ["- (long notes are shortened here to fit)"] : []), ...(gone ? [`- (${gone} older notes are not shown)`] : [])].join("\n");
  };
  let list = notes.slice(-most);
  for (const chars of NOTE_CHARS) { const t = text(list, chars); if (bytes(t) <= room) return t; }
  while (list.length && bytes(text(list, NOTE_CHARS.at(-1))) > room) list = list.slice(1);
  return text(list, NOTE_CHARS.at(-1));
}
/**
 * HST-33: the department reports of Queen Bee's review in at most `room` bytes. items: [{ head, body, end }]. They share the room, and every
 * cut carries its mark. Without room for the shortest useful piece only the heads are left, each with a line that says so.
 */
export function fitReports(items, { room = Infinity, chars = REVIEW_REPORT_CHARS_INLINE } = {}) {
  const share = (n) => { const each = shareBudget(items.map((r) => r.body.length), n); return items.map((r, i) => `${r.head}\n${clipReport(r.body, each[i]).text.toWellFormed()}${r.end}`).join("\n\n"); };
  let n = Math.min(chars, room);
  let text = share(n);
  while (bytes(text) > room && n > 200) { n = Math.floor(n * Math.min(0.9, Math.max(0.5, room / bytes(text)))); text = share(n); }
  if (bytes(text) <= room) return text;
  const bare = (list) => [...list.map((r) => `${r.head}\n(There was no room for this report. It is in the chat of the department.)${r.end}`), ...(list.length < items.length ? [`(${items.length - list.length} more departments are not shown)`] : [])].join("\n\n");
  let list = items;
  while (list.length && bytes(bare(list)) > room) list = list.slice(0, -1);
  return bare(list);
}

/**
 * The reports of one review as text. items: [{ taskId, head, body, lines, known }]: head = "[done] <task>", body = the bee's own words,
 * lines = the server's lines under it, known = the Lead already reviewed it in this very session.
 * save(taskId, text) -> path | null keeps a clipped report whole.
 */
export function reviewList(items, { budget = REVIEW_REPORT_CHARS, save = null } = {}) {
  const fresh = items.filter((x) => !x.known);
  const share = new Map(shareBudget(fresh.map((x) => x.body.length), budget).map((n, i) => [fresh[i], n]));
  const indent = (s) => s.split("\n").join("\n  ");
  return items.map((x) => {
    if (x.known) return `- ${x.head} (you already reviewed this)`;
    const file = x.body.length > share.get(x) && save ? save(x.taskId, [x.body, ...x.lines].join("\n")) : null;
    return `- ${x.head}\n  ${indent([clipReport(x.body, share.get(x), { file }).text, ...x.lines].join("\n"))}`;
  }).join("\n");
}

/** The report files: <dataDir>/studio_reports/<jobId>/<taskId>.md. One job's folder is all a Lead of that job is ever given. */
export function createReportFiles({ dataDir = null, scrub = (s) => s } = {}) {
  const base = dataDir ? path.resolve(dataDir) : null;
  const root = base ? path.join(base, REPORTS_DIR) : null;
  /** Never through a link or a junction: this folder really lies in `parent`, under its own name. "missing" = there is nothing yet. */
  const real = (dir, parent) => {
    let st;
    try { st = fs.lstatSync(dir); } catch (e) { return e?.code === "ENOENT" ? "missing" : false; }
    try { const at = fs.realpathSync(dir); return st.isDirectory() && path.dirname(at) === fs.realpathSync(parent) && path.basename(at) === path.basename(dir); } catch { return false; }
  };
  /** The report folder itself is checked every time, before anything is made, handed out, written or removed below it. */
  const rootIs = (...wanted) => Boolean(root) && wanted.includes(real(root, base));
  /** This job's folder, or null when its name or its real place is not allowed. It need not exist yet. */
  const folder = (jobId) => {
    if (!root || !ID_RE.test(String(jobId)) || !rootIs(true, "missing")) return null;
    const dir = path.join(root, String(jobId));
    return real(dir, root) ? dir : null;
  };
  return {
    folder,
    save(jobId, taskId, text) {
      const dir = folder(jobId);
      if (!dir || !ID_RE.test(String(taskId))) return null;
      try {
        fs.mkdirSync(root, { recursive: true });
        if (!rootIs(true)) return null;
        fs.mkdirSync(dir, { recursive: true });
        if (real(dir, root) !== true) return null;
        const file = path.join(dir, `${taskId}.md`);
        fs.rmSync(file, { force: true }); // a link of that name goes, not what it points to
        fs.writeFileSync(file, String(scrub(String(text ?? "")) ?? ""), { encoding: "utf8", flag: "wx" });
        return file;
      } catch { return null; }
    },
    remove(jobId) {
      const dir = folder(jobId);
      if (dir && real(dir, root) === true) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the next start tries again */ } }
    },
    /** Start of the app: only jobs that can still go on keep their files. */
    sweep(keep) {
      let names = [];
      try { names = rootIs(true) ? fs.readdirSync(root) : []; } catch { return; }
      for (const n of names) if (!keep.has(n)) this.remove(n);
    },
  };
}
