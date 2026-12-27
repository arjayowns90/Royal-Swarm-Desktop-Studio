// v2.12.0 gallery: made-up Godot project "lantern-cove" for the four workflow shots (47..50). Everything is synthetic and lives in
// the throwaway folder of demo_server.mjs. The cards are the real ones: the note goes through the real Fresh Start route (only the AI
// answer is prepared), and the motion warning comes from the real check of twelve flat drawn frames.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sha256 } from "../server/image_metrics.mjs";
import { checkMotion, engineLog } from "../server/motion_check.mjs";
import { productionGateOf } from "../server/production_gate.mjs";
import { captureHashOf } from "../server/proof_capture.mjs";

const NOTE = (codes) => `## Done
- Lantern puzzle in scenes/cove.tscn works: three lanterns open the sea gate. 18 of 18 tests pass.
- Tide timer runs on the server clock. Checked with two clients.
## Left
- Sound for the sea gate.
- Boat dock: collision at the left edge lets the player fall through.
- Save the state of the lanterns when the player leaves the cove.
## Decided + Why
- Lantern order is fixed, because players could not find a random order in the play test.
- Water is a tile layer and no shader, because the shader dropped below 60 fps on the laptop.
## Open
- Nobody has tested the tide timer with a slow connection.
## Quotes
- Keep the first lantern close to the start, so nobody gets lost.
## Codes
${codes.map((c) => `- ${c}`).join("\n")}`;

/** The prepared answer for the Fresh Start seat, or null for every other run. It reads the real files, like a model would. */
export function workflowReply({ cwd = "", prompt = "" }) {
  if (!/^You write the handover note for a long chat/.test(prompt)) return null;
  const codes = fs.readdirSync(cwd).sort().flatMap((f) => [...fs.readFileSync(path.join(cwd, f), "utf8").matchAll(/code ([\w-]+)\]/g)].map((m) => m[1]));
  return NOTE(codes);
}

const DRAW = `(() => {
  const W = 640, H = 360;
  const frame = (hx, hy) => {
    const c = document.createElement("canvas"); c.width = W; c.height = H; const x = c.getContext("2d");
    const box = (f, a, b, w, h) => { x.fillStyle = f; x.fillRect(a, b, w, h); };
    const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "#14203a"); g.addColorStop(1, "#2f5d73"); x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.fillStyle = "#e9e2c8"; x.beginPath(); x.arc(540, 62, 24, 0, 7); x.fill();
    box("#1d3b4c", 0, 250, W, 110); for (let k = 0; k < 9; k++) box("#2a5568", 20 + k * 72, 262 + (k % 3) * 26, 40, 4);
    box("#3a2c25", 0, 232, 420, 26); box("#4c3a2f", 0, 226, 420, 8); for (const p of [40, 170, 300, 400]) box("#2c211c", p, 258, 10, 70);
    for (const p of [110, 240, 370]) { box("#2c211c", p, 150, 5, 78); box("#f5b942", p - 7, 134, 19, 20); box("#fff0b8", p - 2, 139, 9, 10); }
    box("#c65a3a", hx, hy, 26, 34); box("#e8b48a", hx + 4, hy - 18, 18, 18); box("#22303a", hx + 2, hy + 34, 9, 12); box("#22303a", hx + 15, hy + 34, 9, 12);
    return c.toDataURL("image/png").split(",")[1];
  };
  return Array.from({ length: 12 }, (_, i) => (i === 6 ? frame(500, 60) : frame(60 + i * 5, 180)));
})()`;

const CONTRACT = {
  pillars: [{
    id: "keeper", title: "The lantern keeper", visual: true, methodId: "sprites", candidates: [{ id: "sprites", title: "Drawn sprite frames" }, { id: "rig", title: "Cutout rig" }],
    observables: [{ id: "walk", text: "The keeper walks along the pier without a visible jump", level: "must" }],
  }],
  obligations: [], rules: [],
};

/** Creates the project. -> { projectId, longChat, stuckCard(), finishedJob(), proof(evaluate) }: each returns the chat to open. */
export function seedWorkflowDemo({ app, baseDir }) {
  const { store } = app; const rows = store.studioStore;
  const dir = path.join(baseDir, "projects", "lantern-cove"); fs.mkdirSync(path.join(dir, "scenes"), { recursive: true });
  fs.writeFileSync(path.join(dir, "project.godot"), "[display]\nwindow/size/viewport_width=640\nwindow/size/viewport_height=360\n");
  fs.writeFileSync(path.join(dir, "scenes", "cove.tscn"), "[gd_scene format=3]\n");
  const git = (...a) => execFileSync("git", ["-c", "user.name=Demo", "-c", "user.email=demo@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: "ignore", timeout: 15_000, windowsHide: true });
  try { git("init", "-b", "main"); git("add", "."); git("commit", "-m", "Open the sea gate with three lanterns"); } catch { /* without git the note only has fewer facts */ }
  const projectId = store.addProject({ name: "lantern-cove", path: dir }).id;
  store.updateProject(projectId, { studio: { enabled: true } });
  const say = (id, role, text, usage = null) => store.addMessage(id, { role, text, meta: role === "queen" ? { model: "Claude Opus 5.6 High" } : {}, usage });
  let job = null;
  /** One job at a time: the card always belongs to the newest one. */
  const ready = (threadId, spent) => {
    if (job) rows.updateJob(job.id, { status: "merged" });
    job = rows.createJob({ projectId, threadId, status: "ready", workspace: "isolated_worktrees", limits: { maxLaunches: 24, maxMinutes: 120 }, spent: { launches: 9, startedAt: Date.now() - 900_000, ...spent } }).job;
    return job;
  };

  function longChat() {
    const id = store.addThread({ projectId, title: "Queen Bee — Lantern Cove" }).id;
    const talk = [
      ["Build the lantern puzzle for the cove. Keep the first lantern close to the start, so nobody gets lost.", "The puzzle is planned as three lanterns that open the sea gate. Two bees work on it: one on the scene, one on the tests."],
      ["Players did not find the random order in the play test.", "Agreed. The order is fixed now, and the first lantern stands next to the start."],
      ["The water shader is slow on the laptop.", "The water is a tile layer now. The laptop is back above 60 fps."],
      ["Does the tide run the same for two players?", "Yes. The tide timer uses the server clock. Two clients showed the same tide for ten minutes."],
      ["What is left?", "Three things: the sound of the sea gate, the collision at the left edge of the boat dock, and saving the lanterns."],
    ];
    talk.forEach(([q, a], i) => { say(id, "user", q); say(id, "queen", a, { inputTokens: 1_800 + i * 300, cacheReadTokens: 96_000 + i * 32_000, outputTokens: 700 }); });
    return id;
  }
  function stuckCard() {
    const id = store.addThread({ projectId, title: "Boat dock" }).id;
    say(id, "user", "Fix the collision at the left edge of the boat dock and add the sea gate sound.");
    say(id, "queen", "- The sea gate sound is finished and tested.\n- The dock collision failed three times with the same error. That task is parked, and nothing else waits for it.\n- Pick below how the dock should go on.");
    const entry = { id: "stk_demo", trigger: "task_exhausted", taskId: null, deptId: null, title: "Fix the collision at the left edge of the boat dock", error: "dock_test.gd: expected the player at y = 226, got y = 640", tail: "", tries: 3, at: Date.now(), offered: true, investigated: false, settled: null };
    const j = ready(id, { stuck: { [entry.id]: entry }, waxSeal: { status: "passed", summary: "18/18 checks passed", checkedAt: Date.now() } });
    app.orchestrator.offerStudioAction({ threadId: id, jobId: j.id, entry });
    return id;
  }
  function finishedJob() {
    store.updateProject(projectId, { studio: { blindReview: true } });
    const id = store.addThread({ projectId, title: "Save the lanterns" }).id;
    say(id, "user", "Save which lanterns burn when the player leaves the cove. Old saves must still load.");
    say(id, "queen", "The lanterns are saved now, and all 21 checks pass. Blind Review found two problems, so please look at them before you merge.");
    ready(id, {
      waxSeal: { status: "passed", summary: "21/21 checks passed", checkedAt: Date.now() }, fencedChanges: ["scripts/tide_timer.gd"],
      blindReview: {
        status: "findings", reviews: 1, fixRounds: 0, summary: "GPT-6.3 Astra found 2 problems.", binaries: ["art/lantern_lit.png"],
        findings: [
          { id: "f1", severity: "high", file: "scripts/save_game.gd", problem: "A save from before this change has no \"lanterns\" entry, and loading it stops with an error. The request says that old saves must still load.", confirmed: true },
          { id: "f2", severity: "medium", file: "scripts/lantern.gd", problem: "The lantern is saved before its flame has changed, so the last lantern can be lost.", confirmed: true },
        ],
      },
    });
    return id;
  }
  async function proof(evaluate) {
    const id = store.addThread({ projectId, title: "Prove the keeper" }).id;
    say(id, "user", "Prove that the keeper walks cleanly along the pier.");
    say(id, "queen", "The three proof pictures passed. The check of all frames found a jump, so look at the suspect frame before you approve.");
    const gate = productionGateOf(store); const d = gate.saveDraft({ projectId, contract: CONTRACT }); gate.approve({ projectId, revision: d.revision, contractHash: d.contractHash, userInitiated: true });
    const raw = path.join(baseDir, "motion-raw"); fs.mkdirSync(raw, { recursive: true });
    const files = (await evaluate(DRAW)).map((b64, i) => { const f = path.join(raw, `frame${String(i).padStart(8, "0")}.png`); fs.writeFileSync(f, Buffer.from(b64, "base64")); return f; });
    const motion = await checkMotion(files);
    if (motion.status !== "checked" || !motion.warnings.length) throw new Error(`the motion check found nothing: ${JSON.stringify(motion)}`);
    const { suspects: picks, ...motionCheck } = motion;
    const out = path.join(store.dataDir, "proof-captures", projectId, "cap_demo_v212"); fs.mkdirSync(out, { recursive: true });
    const keep = (from, n) => { const buffer = fs.readFileSync(from); fs.writeFileSync(path.join(out, `frame_${n}.png`), buffer); return { file: `frame_${n}.png`, hash: sha256(buffer), bytes: buffer.length, width: 640, height: 360 }; };
    const frames = [0, 4, 11].map((i, k) => keep(files[i], k + 1)); const captureHash = captureHashOf(frames.map((f) => f.hash));
    const log = engineLog({ stdout: "Godot Engine v4.8\nSCRIPT ERROR: Invalid access to property 'flame' on a null instance.\n", stderr: "ERROR: Condition \"!tex.is_valid()\" is true. Returning.\n" });
    store.methodStore.addEvidence({ projectId, revision: d.revision, pillarId: "keeper", captureHash, recipeHash: "demo", integrationHash: "demo", grade: "captured", payload: { kind: "capture", captureId: "cap_demo_v212", rung: 1, width: 640, height: 360, frames, motionCheck, suspects: picks.map((i, k) => keep(files[i], k + 4)), engineLog: log } });
    store.methodStore.setGate({ projectId, pillarId: "keeper", revision: d.revision, state: "locked", verdict: "PASS", details: { basis: "critic", message: "The proof passed and waits for your approval.", awaitingApproval: true, reviewer: "independent", captureHash, checkedAt: Date.now() } });
    ready(id, { waxSeal: { status: "passed", summary: "18/18 checks passed", checkedAt: Date.now() }, proofSeal: { status: "passed", verdict: "PASS", summary: "Proof passed", checkedAt: Date.now() } });
    return id;
  }
  return { projectId, longChat, stuckCard, finishedJob, proof };
}
