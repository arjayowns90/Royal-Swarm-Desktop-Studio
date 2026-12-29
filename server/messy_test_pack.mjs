// v2.15.0: the messy test pack. Six untidy situations a clean test never shows, built the same way every time, for the hidden test
// copy of a live test. Everything lies in a new folder under the system's temp folder, and `env` points a test copy at it, so the
// real app data is neither read nor written.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "./checkpoints.mjs";
import { cacheFile } from "./data_layout.mjs";
import { StateStore } from "./state_store.mjs";
import { bothBrandEnv } from "./brand_names.mjs"; // v1.1.9 (DAT-19)
import { saveUsageCache, USAGE_CACHE_FILE } from "./telemetry.mjs";

export const MESSY_SCENARIOS = Object.freeze([
  Object.freeze({ id: "stale_usage", title: "Old usage numbers in the cache" }),
  Object.freeze({ id: "compacted_chat", title: "A shortened chat with a finished Studio job" }),
  Object.freeze({ id: "long_path", title: "A very long Windows path" }),
  Object.freeze({ id: "unsaved_files", title: "Unsaved and untracked files" }),
  Object.freeze({ id: "blocked_read", title: "A file read that Gemini was refused" }),
  Object.freeze({ id: "second_question", title: "A second question card while the user types" }),
]);
const PREFIX = "hmd-messy-";
/** The pack's own clock: the same input always gives the same content. */
export const MESSY_NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const MARKER = ".royalswarm-messy-pack";
/** A pack made before v1.1.9 has this one. */
const LEGACY_MARKER = ".hivemind-messy-pack";
const DAY = 86_400_000;

const inside = (root, p) => { const r = path.relative(root, p); return Boolean(r) && !r.startsWith("..") && !path.isAbsolute(r); };
const tempRoot = () => fs.realpathSync.native(os.tmpdir());
/** Refuses every folder that is not below the system's temp folder, also one that only points out of it. */
export function assertTempFolder(dir) {
  const real = fs.realpathSync.native(dir);
  if (!inside(tempRoot(), real)) throw new Error("The messy test pack only works in the temp folder. Nothing was written.");
  return real;
}

/**
 * -> { dir, dataDir, projectDir, env, scenarios: { id: { title, ...what to open and what to expect } }, cleanup() }
 * parent: an existing folder below the temp folder (default: the temp folder itself).
 */
export async function createMessyPack({ parent = os.tmpdir(), now = MESSY_NOW } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(path.resolve(parent) === path.resolve(os.tmpdir()) ? tempRoot() : assertTempFolder(parent), PREFIX)));
  assertTempFolder(dir);
  const at = (...p) => path.join(dir, ...p);
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  const cleanup = () => {
    if (!fs.existsSync(dir)) return;
    if (!path.basename(dir).startsWith(PREFIX) || ![MARKER, LEGACY_MARKER].some((m) => fs.existsSync(at(m)))) throw new Error("This is not a messy test pack, so it is not deleted.");
    assertTempFolder(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  write(at(MARKER), "Test data. Safe to delete.\n");
  let store = null;
  try {
    const dataDir = at("data"); const projectDir = at("project"); const home = at("home");
    for (const d of [dataDir, projectDir, home, at("home", "AppData", "Roaming"), at("home", "AppData", "Local"), at("temp")]) fs.mkdirSync(d, { recursive: true });
    // a test copy that gets this has no way back to the real profile
    const env = {
      ROYALSWARM_DATA_DIR: dataDir, HIVEMIND_DESKTOP_DATA_DIR: dataDir, CLI_SWARM_STATE: at("board.json"), HOME: home, USERPROFILE: home, APPDATA: at("home", "AppData", "Roaming"), LOCALAPPDATA: at("home", "AppData", "Local"),
      XDG_CONFIG_HOME: at("home", ".config"), TEMP: at("temp"), TMP: at("temp"), TMPDIR: at("temp"), ...bothBrandEnv({ ACCESS_TOKEN: undefined }),
    };

    // 1. usage numbers from nine days ago whose windows have long ended
    const cache = cacheFile(dataDir, USAGE_CACHE_FILE);
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    const old = now - 9 * DAY;
    if (!saveUsageCache(cache, { providers: { claude: { source: "cache", weeklyPct: 97, weeklyResetsAt: now - 2 * DAY, weeklyAt: old, weeklySource: "cache", weeklyLiveAt: old, weeklyAbsentAt: 0, fiveHPct: 88, fiveHResetsAt: old + 5 * 3_600_000, fiveHAt: old, fiveHSource: "cache", fiveHLiveAt: old, fiveHAbsentAt: 0, at: old } }, meta: { claude: { label: "Claude CLI", tier: "flagship", available: true } } }, old)) throw new Error("the usage cache could not be written");

    // 4. (before the chat, because the project must exist) a change that is not saved and a file Git does not know
    write(path.join(projectDir, "notes.txt"), "first line\n");
    write(path.join(projectDir, "src", "main.txt"), "saved\n");
    const g = async (...a) => { const r = await git(["-c", "user.name=Test Bee", "-c", "user.email=bee@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", `core.hooksPath=${at("no-hooks")}`, "-c", "core.longpaths=true", ...a], { cwd: projectDir, env: { GIT_AUTHOR_DATE: new Date(now).toISOString(), GIT_COMMITTER_DATE: new Date(now).toISOString(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: at("no-config") } }); if (!r.ok) throw new Error(`git ${a[0]}: ${r.stderr || r.error}`); return r.stdout.trim(); };
    await g("init", "-q", "-b", "main"); await g("add", "-A"); await g("commit", "-q", "-m", "first");
    const commit = await g("rev-parse", "HEAD");
    write(path.join(projectDir, "notes.txt"), "first line\nnot saved yet\n");
    write(path.join(projectDir, "src", "brand new.txt"), "Git does not know this file\n");

    // 3. longer than the old Windows limit of 260 characters
    let deep = projectDir;
    for (let i = 1; deep.length < 300; i++) deep = path.join(deep, `a-folder-with-a-rather-long-name-${String(i).padStart(2, "0")}`);
    const longFile = write(path.join(deep, "the file at the very end.txt"), "still readable\n");

    // 2. and 6. a real store: a chat that was shortened, a finished Studio job, and two question cards
    store = new StateStore({ dataDir, swarmStatePath: env.CLI_SWARM_STATE, storage: "sqlite" });
    const project = store.addProject({ name: "Messy project", path: projectDir });
    const chat = store.addThread({ title: "Shortened chat", projectId: project.id });
    for (let i = 1; i <= 12; i++) store.addMessage(chat.id, { role: i % 2 ? "user" : "assistant", text: `Old message ${i}` });
    store.setMessages(chat.id, [{ id: "msg_summary", role: "system", text: "Summary of 12 older messages.", meta: { compacted: true }, at: now - DAY }, { id: "msg_after", role: "user", text: "And now the next step", meta: {}, at: now - DAY + 60_000 }]);
    const job = store.studioStore.createJob({ id: "job_messy_done", projectId: project.id, threadId: chat.id, status: "ready", workspace: "in_place_checkpointed", spent: { launches: 3, waxSeal: { status: "passed", summary: "1 check passed", checkedAt: now - DAY } } });
    if (!job.ok) throw new Error(`the finished job could not be saved: ${job.error}`);
    const asking = store.addThread({ title: "Two questions", projectId: project.id });
    const card = (id, question) => ({ role: "system", text: question, meta: { questions: { id, status: "pending", answers: null, items: [{ question, options: ["Yes", "No"], multiSelect: false }] } } });
    const first = store.addMessage(asking.id, card("qc_first", "Use the blue version?"));
    const second = card("qc_second", "Also rename the button?");
    store.flush();
    const typing = write(at("second_question.json"), JSON.stringify({ threadId: asking.id, firstMessageId: first.id, draft: "Half a sentence the user is st", steps: [{ atMs: 0, do: "type", text: "Half a sentence " }, { atMs: 400, do: "arrive", message: second }, { atMs: 600, do: "type", text: "the user is st" }], expect: "The text stays, the cursor stays, and the second card waits behind the first one." }, null, 2));

    // 5. what the runner hands on when headless agy refuses a read and still reports success
    const refused = path.join(projectDir, ".git", "config");
    const blocked = write(at("blocked_gemini_read.json"), JSON.stringify({ providerId: "gemini", runner: "agy", code: 0, ok: false, text: "", deniedActions: ["read_file"], deniedTools: [{ tool: "read_file", path: refused }], error: `agy refused read_file on ${refused}` }, null, 2));

    const scenarios = {
      stale_usage: { file: cache, expect: "The old numbers are shown as old and block nobody." },
      compacted_chat: { threadId: chat.id, jobId: "job_messy_done", projectId: project.id, archived: 12, expect: "The summary, the archive and the finished job are all there." },
      long_path: { file: longFile, length: longFile.length, expect: "The file can be listed, read and deleted." },
      unsaved_files: { folder: projectDir, commit, changed: ["notes.txt"], untracked: ["src/brand new.txt"], expect: "Both files are named before anything could overwrite them." },
      blocked_read: { file: blocked, path: refused, expect: "The refused path is named and the work goes on." },
      second_question: { file: typing, threadId: asking.id, expect: "Typing is never interrupted." },
    };
    for (const s of MESSY_SCENARIOS) scenarios[s.id] = { title: s.title, ...scenarios[s.id] };
    return { dir, dataDir, projectDir, env, scenarios, id: crypto.createHash("sha256").update(MESSY_SCENARIOS.map((s) => s.id).join()).digest("hex").slice(0, 12), cleanup };
  } catch (e) {
    try { store?.close(); store = null; } catch { /* the first error matters more */ }
    try { cleanup(); } catch { /* the temp folder is cleaned by the system */ }
    throw e;
  } finally { store?.close(); }
}
