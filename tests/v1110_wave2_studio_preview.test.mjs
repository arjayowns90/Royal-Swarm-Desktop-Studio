// v1.1.10 Wave 2, lane 2D: busy work keeps its project, chat and department (#5, #6, #10), nobody gets a .git folder (B-65), and the
// worktree preview (B-23, B-52, B-53). Fake CLIs, temporary repositories, a real loopback server. No window, no real process.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import path from "node:path";
import { startServer } from "../server/index.mjs";
import * as realRunners from "../server/runners.mjs";
import { coveredByGrant, insideGitFolder } from "../server/studio_ownership.mjs";
import { createPreviewManager, detectPreviewCommand, validatePreviewCommand } from "../server/worktree_preview.mjs";
import { closeAll, git, has, json, makeHive, makeRepo, script, T, until, write } from "./v2120_studio_rig.mjs";
import { tempDir } from "./temp_dirs.mjs";

after(closeAll);
const conflict = (f, re = /working right now/) => assert.throws(f, (e) => e.status === 409 && re.test(e.message));

describe("#5 and #10: the real server refuses to take a project away from running work", { timeout: 100_000 }, () => {
  const TOKEN = "wave-two-tok"; let app; let one; let two;
  before(async () => {
    const dir = tempDir("rsds-w2d-");
    app = await startServer({
      port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: path.join(dir, "home"), accessToken: TOKEN, startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, syncPollMs: 60_000,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])),
      discover: async () => ({ clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }), hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: { ...realRunners, startRun: () => { throw new Error("no CLI in this test"); } },
    });
    two = app.store.addProject({ name: "Two", path: await makeRepo() });
  });
  after(() => app?.close());
  const ask = (method, url, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: app.port, method, path: url, agent: false, headers: { "x-royalswarm-token": TOKEN, "content-type": "application/json" } }, (res) => { let t = ""; res.on("data", (c) => { t += c; }); res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(t || "null") })); });
    r.on("error", reject); r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const fresh = async () => { one = app.store.addProject({ name: "One", path: await makeRepo() }); return app.store.addThread({ projectId: one.id, title: "Busy chat" }); };
  const BUSY = {
    "a working bee": (t) => { app.store.upsertWorker({ id: `w_${t.id}`, threadId: t.id, name: "Bee", status: "working" }); return () => app.store.upsertWorker({ id: `w_${t.id}`, status: "done", endedAt: Date.now() }); },
    "a queued bee": (t) => { app.store.upsertWorker({ id: `q_${t.id}`, threadId: t.id, name: "Bee", status: "queued" }); return () => app.store.upsertWorker({ id: `q_${t.id}`, status: "done", endedAt: Date.now() }); },
    "a thinking Queen": (t) => { app.orchestrator.markBusy(t.id, 1); return () => app.orchestrator.markBusy(t.id, -1); },
    "a waiting message": (t) => { app.orchestrator.messageQueues.set(t.id, [{ id: "q1", text: "next" }]); return () => app.orchestrator.messageQueues.delete(t.id); },
  };
  for (const [name, start] of Object.entries(BUSY)) test(`${name}: no delete, no move, but a new name and a pin; idle again: all of it`, async () => {
    const t = await fresh(); const end = start(t);
    const del = await ask("DELETE", `/api/projects/${one.id}`); assert.equal(del.status, 409); assert.match(del.json.error, /still running in the chat "Busy chat"/); assert.ok(app.store.getProject(one.id));
    for (const [m, url, body] of [["PATCH", `/api/threads/${t.id}`, { projectId: two.id }], ["POST", `/api/threads/${t.id}/update`, { projectId: null, title: "x" }], ["POST", `/api/threads/${t.id}/assign-project`, { path: two.path }]]) {
      const r = await ask(m, url, body); assert.equal(r.status, 409, `${m} ${url}`); assert.match(r.json.error, /move it to another project/);
    }
    assert.equal(app.store.getThread(t.id).projectId, one.id); assert.equal(app.store.getThread(t.id).title, "Busy chat");
    assert.equal((await ask("PATCH", `/api/threads/${t.id}`, { title: "New name", pinned: true, projectId: one.id })).status, 200, "the same project is no move"); assert.equal(app.store.getThread(t.id).title, "New name");
    end(); assert.equal((await ask("PATCH", `/api/threads/${t.id}`, { projectId: two.id })).status, 200); assert.equal((await ask("PATCH", `/api/threads/${t.id}`, { projectId: one.id })).status, 200);
    assert.equal((await ask("DELETE", `/api/projects/${one.id}`)).status, 200);
  });
  test("messages that Stop holds back are no running work", async () => {
    const t = await fresh(); app.orchestrator.messageQueues.set(t.id, [{ id: "q1", text: "next" }]); app.orchestrator.heldQueues.add(t.id);
    assert.equal((await ask("DELETE", `/api/projects/${one.id}`)).status, 200); app.orchestrator.messageQueues.delete(t.id); app.orchestrator.heldQueues.delete(t.id);
  });
});

describe("#6: a department stays while its job is set up or runs", { timeout: 100_000 }, () => {
  test("while the job is only planned: no delete, archive, split or merge, and the job ends well", async () => {
    let go; const h = await makeHive({ run: script({ to: ["UI"] }) }); let seen = null; const wait = new Promise((r) => { go = r; });
    const rows = h.rows(); const update = rows.updateJob; rows.updateJob = (id, patch) => { if (patch?.status === "working" && !seen) { seen = "planning"; const { UI, Core } = h.ids; assert.equal(rows.getJob(id).status, "planning");
      conflict(() => h.studio.remove(UI, { discardMemory: true })); conflict(() => h.studio.remove(UI, { mergeIntoDeptId: Core })); conflict(() => h.studio.updateDept(UI, { archived: true })); conflict(() => h.studio.merge(UI, Core)); conflict(() => h.studio.merge(Core, UI)); conflict(() => h.studio.split(UI, { newName: "Two", moveOwns: [] }));
      h.studio.updateDept(UI, { scope: "Screens" }); go(); } return update(id, patch); };
    await h.go(); await wait; const job = await h.finish(); rows.updateJob = update; assert.equal(seen, "planning"); assert.equal(job.status, "ready");
    assert.doesNotMatch(h.messages().map((m) => m.text).join("\n"), /Cannot read properties/);
  });
  test("while its Lead works it stays too; a finished job lets it go", async () => {
    let tried = 0; let h; h = await makeHive({ run: script({ to: ["UI"], worker: (o, rec) => { tried++; conflict(() => h.studio.remove(h.ids.UI, { discardMemory: true })); write(o.cwd, "ui/new.txt", rec.task); return "done"; } }) });
    await h.go(); const job = await h.finish(); assert.equal(tried, 1); await h.studio.acceptJob(job.id, "keep"); h.studio.remove(h.ids.UI, { discardMemory: true }); assert.equal(h.rows().getDepartment(h.ids.UI), null);
  });
});

describe("B-65: Git's own folder is never granted", { timeout: 100_000 }, () => {
  test("every spelling of it, and nothing that only looks like it", () => {
    for (const p of [".git", ".git/hooks/pre-commit", ".GIT\\config", "vendor/lib/.Git/config", "./.git/x", ".git./config", ".git /config", "GIT~1/hooks/x", ".g\u200bit/config", ".git::$INDEX_ALLOCATION/x"]) assert.equal(insideGitFolder(p), true, p);
    for (const p of [".gitignore", ".github/workflows/x.yml", "docs/git/x", "a.git/x", ".gitattributes", "git", ".gitkeep"]) assert.equal(insideGitFolder(p), false, p);
    const v = (p) => ({ path: p, deptId: null, reason: "unowned" }); assert.equal(coveredByGrant(v(".git/hooks/pre-commit"), [".git"]), false); assert.equal(coveredByGrant(v("vendor/.GIT/config"), ["vendor"]), false); assert.equal(coveredByGrant(v(".github/a.yml"), [".github"]), true);
  });
  for (const workspace of ["isolated_worktrees", "in_place_checkpointed"]) test(`a Lead's request for it starts no bee, and the good path beside it still does (${workspace})`, async () => {
    let asked = false; const h = await makeHive({ workspace, run: script({ to: ["UI"], plans: { UI: [T("Improve UI")] }, worker: (o, rec) => (/Files you may change: ([^\n]*)/.exec(o.prompt)[1].includes("notes.txt") ? (write(o.cwd, "notes.txt", "n\n"), "done") : (write(o.cwd, "ui/x.txt", rec.task), "done")),
      over: { lead_review: () => { if (asked) return undefined; asked = true; return `${json("SHARED_FILE_REQUEST", { paths: [".GIT/hooks/pre-commit", "notes.txt"], task: "Add the hook", reason: "x" })}\n${json("DEPT_REPORT", { status: "partial", summary: "waits" })}`; } } }) });
    await h.go(); await h.finish(); const briefs = h.tasks().map((t) => JSON.parse(t.brief)); assert.deepEqual(briefs.filter((b) => b.sharedGrants).map((b) => b.sharedGrants), [["notes.txt"]]);
    for (const r of h.of("worker")) assert.doesNotMatch(/Files you may change: ([^\n]*)/.exec(r.o.prompt)[1], /\.git\//i); assert.equal(has(h.dir, ".git/hooks/pre-commit"), false);
    assert.match(h.runners.log.map((r) => r.o.prompt).join("\n"), /"\.GIT\/hooks\/pre-commit" was not started: a \.git folder belongs to Git/);
  });
  test("a grant that an older version saved is refused when the job goes on", async () => {
    let hold = true; const h = await makeHive({ run: script({ to: ["UI"], plans: { UI: [T("One"), T("Two", { needs: ["One"] })] }, worker: (o, rec) => { if (rec.task === "One" && hold) { hold = false; return new Promise((r) => setTimeout(() => r("late"), 60_000).unref()); } write(o.cwd, `ui/${rec.task}.txt`, "x"); return "done"; } }) });
    const job = await h.go(); await until(() => !hold, "the first bee"); h.hive.stopAll("update_hold"); await h.studio.whenDone(job.id);
    const two = h.tasks().find((t) => JSON.parse(t.brief).task === "Two"); h.rows().updateTask(two.id, { brief: JSON.stringify({ ...JSON.parse(two.brief), sharedGrants: [".git/hooks"] }) });
    await h.restart(); h.store.setProtocol("full_tilt"); h.studio.resumeJob(job.id, { userInitiated: true }); await h.studio.whenDone(job.id);
    const now = h.rows().getTask(two.id); assert.equal(now.status, "blocked"); assert.match(now.summary, /\.git folder belongs to Git/); assert.equal(h.of("worker").some((r) => r.task === "Two"), false);
  });
});

describe("B-23, B-52, B-53: worktree preview", { timeout: 100_000 }, () => {
  const child = () => { const c = new EventEmitter(); Object.assign(c, { pid: 4242, exitCode: null, signalCode: null, stdout: null, stderr: null }); return c; };
  const rig = (over = {}) => { const spawned = []; let give; const port = new Promise((r) => { give = r; }); const kills = []; return { spawned, kills, give, m: createPreviewManager({ maxPreviews: 1, allocatePort: () => port, killImpl: async (pid) => { kills.push(pid); }, spawnImpl: (...a) => { spawned.push(a); return child(); }, ...over }) }; };
  for (const how of ["stop", "stopAll"]) test(`${how} while the port is looked for starts nothing and frees the slot`, async () => {
    const r = rig(); const dir = tempDir("rsds-w2d-pv-"); const p = r.m.start({ id: "a", worktreePath: dir, cmd: "npm", args: ["run", "dev"], readyTimeoutMs: 50 }); assert.equal(r.m.list().length, 1);
    await (how === "stop" ? r.m.stop("a") : r.m.stopAll()); r.give(45001); const out = await p;
    assert.deepEqual([out.status, out.reason, r.spawned.length, r.kills.length, r.m.list().length], ["failed", "stopped", 0, 0, 0]);
  });
  test("a second start with the same name is not harmed by the stopped first one", async () => {
    const ports = []; const spawned = []; const m = createPreviewManager({ maxPreviews: 1, allocatePort: () => new Promise((r) => ports.push(r)), killImpl: async () => {}, spawnImpl: (...a) => { spawned.push(a); const c = child(); setTimeout(() => { c.exitCode = 1; c.emit("exit", 1, null); }, 20); return c; } });
    const dir = tempDir("rsds-w2d-pv-"); const start = () => m.start({ id: "a", worktreePath: dir, cmd: "npm", args: ["run", "dev"], readyTimeoutMs: 1000 }); const a = start(); await m.stop("a"); const b = start(); ports[0](45001); assert.equal((await a).reason, "stopped"); assert.equal(m.list().length, 1);
    ports[1](45002); assert.match((await b).reason, /process exited/); assert.equal(spawned.length, 1); assert.equal(m.list().length, 0);
  });
  test("a port that cannot be found frees the slot as before", async () => { const r = rig({ allocatePort: async () => { throw new Error("none"); } }); const out = await r.m.start({ id: "a", worktreePath: tempDir("rsds-w2d-pv-"), cmd: "npm", args: ["run", "dev"] }); assert.match(out.reason, /port allocation failed: none/); assert.equal(r.m.list().length, 0); assert.equal(r.spawned.length, 0); });
  test("every form that runs code from the command line is refused", () => {
    const no = [["npx", "-c", "calc"], ["npx", "--call", "calc"], ["npx", "--call=calc"], ["npx", "-y", "-c", "calc"], ["npx", "-p", "vite", "-c", "calc"], ["npx", "-yc", "calc"], ["npx", "--package=vite", "--call=calc"], ["npm", "exec", "--call", "calc"], ["npm", "exec", "--call=calc"], ["npm", "x", "-c", "calc"], ["npm", "exec", "vite", "-c", "calc"], ["npm", "--cal=calc", "exec"], ["pnpm", "exec", "-c", "calc"], ["pnpm", "dlx", "--shell-mode", "calc"], ["pnpm", "--filter", "web", "exec", "-c", "calc"],
      ["node", "--import", "data:text/javascript,1"], ["node", "--import=data:text/javascript,1"], ["node", "-e", "1"], ["node", "--eval=1"], ["node", "-p", "1"], ["node", "--print", "1"], ["node", "-pe", "1"], ["node", "-r", "x"], ["node", "--require=x"], ["node", "-r", "dotenv/config", "-r", "x", "a.js"], ["node", "-r", "./dotenv/config", "a.js"], ["node", "-rx"], ["node", "--loader", "x"], ["node", "--loader=x", "a.js"], ["node", "--experimental-loader", "x"], ["node", "--experimental_loader=x"], ["node", "--watch", "--import", "./x.mjs", "a.js"],
      ["npx", "node", "--import", "x"], ["npm", "exec", "--", "node", "-r", "x"], ["bun", "--preload", "x"], ["bun", "-e", "1"], ["deno", "eval", "1"], ["deno", "run", "data:text/javascript,1"], ["C:/tools/npx.cmd", "-c", "calc"]];
    for (const [cmd, ...args] of no) assert.match(validatePreviewCommand(cmd, args) || "", /inline code execution flag not allowed/, `${cmd} ${args.join(" ")}`);
  });
  test("ordinary previews stay allowed", () => {
    const yes = [["npm", "run", "dev"], ["npm", "run", "dev", "--", "-c", "vite.config.js"], ["npm", "start"], ["pnpm", "dev"], ["pnpm", "dev", "-c", "x.js"], ["pnpm", "--filter", "web", "run", "dev"], ["pnpm", "exec", "vite", "-c", "x.js"], ["yarn", "dev"], ["npx", "vite", "-c", "vite.config.js"], ["npx", "-y", "serve", "-c", "serve.json"], ["npx", "--", "vite", "-c", "x"], ["npx", "http-server", "-p", "8080"], ["npx", "-p", "vite", "vite", "--port", "80"],
      ["vite", "-c", "vite.config.ts"], ["node", "server.js"], ["node", "--watch", "server.js"], ["node", "-r", "dotenv/config", "server.js"], ["node", "--require=dotenv/config", "server.js"], ["node", "server.js", "--import", "seed.json"], ["node", "server.js", "-r", "5"], ["bun", "run", "dev"], ["deno", "task", "dev"], ["deno", "run", "--allow-net", "--import-map=x.json", "main.ts"], ["python", "-m", "http.server"], ["cargo", "run"]];
    for (const [cmd, ...args] of yes) assert.equal(validatePreviewCommand(cmd, args), null, `${cmd} ${args.join(" ")}`);
  });
  test("a package.json with a byte mark is read, and is not written", () => {
    const dir = tempDir("rsds-w2d-bom-"); const text = '\uFEFF{"scripts":{"start":"node x.js","dev":"vite"}}'; write(dir, "package.json", text); assert.deepEqual(detectPreviewCommand(dir), { cmd: "npm", args: ["run", "dev"], script: "dev" });
    let writes = 0; detectPreviewCommand(dir, { readFile: () => { writes++; return text; } }); assert.equal(writes, 1); assert.equal(detectPreviewCommand(dir, { readFile: () => "\uFEFFnot json" }), null);
  });
  test("the rig works in its own repository", async () => { assert.match(await git(await makeRepo(), "status", "--porcelain=v1", "-b"), /main/); });
});
