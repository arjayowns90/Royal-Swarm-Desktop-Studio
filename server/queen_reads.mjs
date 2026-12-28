// v1.1.1 (CTX-08): a raw transcript of a CLI is megabytes of old chat, and one read of it fills Queen Bee's session for good.
// Claude Code gets deny rules and a limit per read (runners.mjs). The other CLIs have neither, so their runs are watched here,
// and a session that swallowed a transcript is not resumed again. A run is never ended for it.
import os from "node:os";
import path from "node:path";

/** The most one read may put into her session (CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS). */
export const QUEEN_READ_MAX_TOKENS = 12_000;
/** A shell command that printed less than this did not load a transcript, it only looked at one. */
export const TRANSCRIPT_MIN_BYTES = 16_000;
/** One rule, stated in every fresh Queen session. */
export const QUEEN_READ_RULE = "FILES: read a big file in parts (offset and limit) and never pass allow_large. Never open or search raw CLI transcripts (.jsonl files under .claude/projects or .codex/sessions); dispatch a read-only scout bee that reports in words.";

/** Tools that load a file into the model's context. */
const LOAD_TOOL_RE = /open|read|view|grep/i;
/** Forward slashes, lower case, and "/c/x" or "/mnt/c/x" as "c:/x". */
const norm = (s) => String(s ?? "").replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase().replace(/(^|[\s"'=(])\/(?:mnt\/)?([a-z])\//g, "$1$2:/");
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The folders the CLIs of this user keep their transcripts in, each one once. */
export function transcriptRoots({ homeDir = os.homedir(), configDir = null, codexHome = process.env.CODEX_HOME } = {}) {
  const dirs = [path.join(homeDir, ".claude", "projects"), configDir && path.join(configDir, "projects"), path.join(homeDir, ".codex", "sessions"), codexHome && path.join(codexHome, "sessions")].filter(Boolean).map((d) => path.resolve(d));
  return dirs.filter((d, i) => dirs.findIndex((x) => norm(x) === norm(d)) === i);
}

/** Does this path, or this shell command, name a .jsonl file in a transcript folder? */
export function isTranscriptPath(text, { roots = transcriptRoots() } = {}) {
  if (typeof text !== "string" || !/\.jsonl/i.test(text)) return false;
  const folders = ["\\.claude[^/\\s\"']*/projects", "\\.codex/sessions", ...roots.map((r) => escapeRe(norm(r).replace(/\/$/, "")))];
  return new RegExp(`(?:${folders.join("|")})(?=[/\\s"'])[^;|&<>\\n]*?\\.jsonl(?![\\w-])`).test(norm(text));
}

/**
 * Watches one run. transcript(res) says whether a raw transcript went into its session. What a sub-agent read (ev.sub) fills its own.
 * Every read of a transcript is kept as the event of its own call: the parser marks that event (denied) when the CLI refuses it
 * later on, so a refusal takes back one read and never another. When no event is marked, each entry of res.deniedTools takes back
 * one read with the same tool and path.
 */
export function createReadWatch({ roots = transcriptRoots() } = {}) {
  const reads = [];
  return {
    note(ev) {
      if (ev?.type !== "tool" || ev.sub === true || !isTranscriptPath(ev.detail, { roots })) return;
      if (ev.name === "shell" ? (ev.bytes == null || ev.bytes >= TRANSCRIPT_MIN_BYTES) : LOAD_TOOL_RE.test(String(ev.name || ""))) reads.push(ev);
    },
    transcript(res) {
      const left = reads.filter((ev) => ev.denied !== true);
      if (left.length === reads.length) for (const d of Array.isArray(res?.deniedTools) ? res.deniedTools : []) {
        const at = d?.path ? left.findIndex((ev) => ev.name === d.tool && norm(ev.detail).includes(norm(d.path))) : -1;
        if (at >= 0) left.splice(at, 1);
      }
      return left.length > 0;
    },
  };
}
