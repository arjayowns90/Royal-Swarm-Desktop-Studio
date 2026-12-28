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
