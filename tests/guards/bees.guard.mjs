// Mechanism: Workers and Data & Isolation, v2.14.0 — the four bands of the Bees panel (BEE-01), 8 pictures per Queen turn (CTX-06), the ceiling of her session (CTX-07), her reads (CTX-08), what it hands over (CTX-09),
// readers that wait for readers (WRK-36) and Astra's web switch (WRK-37). See docs/DESIGN_RULES.md.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "bees",
  mechanism: "Workers",
  rules: ["bees:grouped-panel", "bees:queen-picture-limit", "bees:reader-reports", "bees:codex-web-switch", "bees:queen-session-ceiling", "bees:queen-read-limits", "bees:rotation-recap", "bees:queen-updates", "bees:busy-is-not-blocked", "bees:real-context-limits", "bees:context-reaches-cli"],
};

const ORCH = "server/orchestrator.mjs"; const PICS = "server/queen_pictures.mjs"; const WAVE = "server/wave_planner.mjs"; const RUN = "server/runners.mjs";
const PANEL = "web/bees_panel.js"; const APP = "web/app.js"; const STORE = "server/state_store.mjs"; const CSS = "web/styles.css"; const FILL = "server/bees_backfill.mjs"; const METER = "server/context_meter.mjs"; const STUDIO = "server/studio.mjs"; const READS = "server/queen_reads.mjs"; const RECAP = "server/rotation_recap.mjs"; const SUGGEST = "server/prompt_suggest.mjs"; const INDEX = "server/index.mjs";
const mod = (ctx, rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
/** The scanned text itself runs, not the file on disk. Only for a module that imports nothing but Node's own. */
const modText = (ctx, rel) => import(`data:text/javascript;charset=utf-8,${encodeURIComponent(ctx.text(rel) || "")}`);
/** The same for a page module: what it imports next to itself still comes from the disk. */
const modPage = (ctx, rel) => import(`data:text/javascript;charset=utf-8,${encodeURIComponent((ctx.text(rel) || "").replace(/( from )"(\.\/[^"]+)"/g, (_, from, file) => `${from}"${pathToFileURL(path.join(ctx.root, path.dirname(rel), file)).href}"`))}`);
const between = (s, from, to) => { const i = s.indexOf(from); const j = i < 0 ? -1 : s.indexOf(to, i + from.length); return j < 0 ? "" : s.slice(i, j); };

export async function run(ctx) {
  const out = [];
  const code = Object.fromEntries([ORCH, PICS, WAVE, RUN, PANEL, APP, STORE, FILL, METER, STUDIO, READS, RECAP, SUGGEST, INDEX].map((f) => [f, stripJsComments(ctx.text(f) || "")]));
  const orch = code[ORCH];
  const check = (list) => (ok, detail) => { if (!ok) list.push(detail); };
  const selfTest = async (list, file, fn, load = mod) => { try { await fn(await load(ctx, file)); } catch (e) { list.push(`${file}: self-test failed: ${e?.message || e}`); } };

  // BEE-01
  const bp = []; const bee = check(bp);
  bee(/groups: beesGroups\(\) \}\)/.test(code[APP]) && /beesView\.follow\(pid\);/.test(code[APP]), `${APP}: the panel must be drawn by project, and the open chat's project must open`);
  bee(/let beesFinishedOpen = localStorage\.getItem\("hmd_bees_finished"\) === "1";/.test(code[APP]), `${APP}: Finished Bees must start closed`);
  bee(/let beesQueuedOpen = localStorage\.getItem\("hmd_bees_queued"\) !== "0";/.test(code[APP]) && /let beesActiveOpen = localStorage\.getItem\("hmd_bees_active"\) !== "0";/.test(code[APP]), `${APP}: Queued Bees and Active Bees must start open, and stay closed once the user closed them`);
  bee(/beesHtml\(workers, \{[^\n]*queuedOpen: beesQueuedOpen, activeOpen: beesActiveOpen,/.test(code[APP]), `${APP}: the panel must be drawn with the bands the user closed`);
  bee(/if \(S\.st && beeWarnKey\(liveBees\(\), now\) !== beesWarned\) renderBees\(\);/.test(code[APP]), `${APP}: a folded project must show a stall without waiting for the next event`);
  bee(/pid === active \|\| \(band === "active" && pinned\.has\(pid\)\)/.test(code[PANEL]), `${PANEL}: a pinned project must stay open`);
  bee(/if \(bees\) state\.droppedBees = \(Number\(state\.droppedBees\) \|\| 0\) \+ bees;/.test(code[STORE]) && /kv: \["droppedBees"\]/.test(code[STORE]), `${STORE}: a dropped record must stay in the running total, and the total must be saved`);
  // v1.1.1: the real function runs on made-up rows, so any way of letting Queen turns eat the places of the bees is found
  try {
    const cap = new Function("isQueenBee", "workerFinishedMs", "STALE_WORKER_STATUSES", "WORKER_HISTORY_MAX", "QUEEN_HISTORY_MAX",
      `${between(code[STORE], "function queenTurnsToKeep(", "\n}\n")}\n}\n${between(code[STORE], "export function capWorkerHistory(", "\n}\n").replace("export ", "")}\n}\nreturn capWorkerHistory;`)(
      (w) => w.role === "queen", (w) => w.endedAt || 0, ["working", "queued", "starting"], 5, 2);
    const rows = (n, role, o = {}) => Array.from({ length: n }, (_, i) => ({ id: `${role}${i}`, role, threadId: "t", status: "done", endedAt: (role === "queen" ? 1000 : 1) + i, ...o }));
    const after = (workers) => { const st = { workers }; cap(st); const n = (role) => st.workers.filter((w) => w.role === role).length; return `${n("worker")} ${n("queen")} ${st.droppedBees || 0}`; };
    bee(after([...rows(5, "worker"), ...rows(9, "queen")]) === "5 2 0", `${STORE}: Queen turns must never share the history limit of the bees, nor count as dropped bees`);
    bee(after([...rows(7, "worker"), ...rows(9, "queen")]) === "5 2 2", `${STORE}: only bees over their own limit are dropped and counted`);
    bee(after([...rows(5, "worker"), ...rows(3, "worker", { status: "queued" })]) === "8 0 0", `${STORE}: queued and working bees must take no place from finished ones`);
    bee(after([...rows(7, "worker", { status: "queued" }), ...rows(9, "queen", { status: "working" })]) === "7 9 0", `${STORE}: a live or queued row is never dropped`);
  } catch (e) { bee(false, `${STORE}: capWorkerHistory() could not be checked: ${e?.message || e}`); }
  bee(/export const WORKER_HISTORY_MAX = 500;/.test(code[STORE]) && /export const QUEEN_HISTORY_MAX = \d+;/.test(code[STORE]), `${STORE}: 500 places for the bees, and a separate limit for Queen turns`);
  const fillStep = between(code[STORE], "backfillDroppedBees(option) {", "\n  }\n");
  bee(/if \(!option \|\| this\.state\[BACKFILL_KEY\]\) return false;/.test(fillStep) && /this\.state\.droppedBees = Math\.max\(Number\(this\.state\.droppedBees\) \|\| 0, found\.missingCount\);/.test(fillStep) && /beesBackfill = !process\.env\.NODE_TEST_CONTEXT/.test(code[STORE]), `${STORE}: the backfill runs once, only raises the total, and is off under the test runner`);
  bee(/searchParams\.set\("immutable", "1"\)/.test(code[FILL]) && /\{ readOnly: true \}/.test(code[FILL]) && !/\bfs\.(?:write|append|rm|unlink|rename|copy|mkdir|truncate)/.test(code[FILL]) && (code[FILL].match(/isSymbolicLink\(\)/g) || []).length === 2, `${FILL}: old data is only read, leaves no file behind, and links are never followed`);
  for (const line of (ctx.text(CSS) || "").split("\n")) if (/^\s*[^{]*\.bz-[^{]*\{/.test(line) && /backdrop-filter|will-change/.test(line)) bee(false, `${CSS}: no blur or layer hint in the Bees panel: ${line.trim().slice(0, 80)}`);
  await selfTest(bp, PANEL, (P) => {
    const now = 1_800_000_000_000; const view = P.createBeeGroups(); view.follow("a");
    const groups = { view, threadId: "ta", projects: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }], threads: [{ id: "ta", projectId: "a" }, { id: "tb", projectId: "b" }], summaries: { a: { departments: [{ id: "d", name: "Art" }] } }, dropped: 40 };
    const live = (id, threadId, o = {}) => ({ id, name: id, threadId, status: "working", startedAt: now - 5000, lastActivityAt: now - 1000, ...o });
    const workers = [live("q_other", "tb", { role: "queen" }), live("one", "ta", { deptId: "d" }), live("two", "tb", { lastActivityAt: now - 3_600_000, startedAt: now - 7_200_000 }), live("wait", "tb", { status: "queued", waitReason: "Waiting for two" }), live("old", "ta", { status: "done", endedAt: now })];
    const html = P.beesHtml(workers, { now, groups, finishedOpen: false });
    const at = ["queen", "queued", "buzzing", "finished"].map((k) => html.indexOf(`data-sec="${k}"`));
    bee(at.every((x, i) => x >= 0 && (i === 0 || x > at[i - 1])) && html.indexOf("data-bz-scroll") > at[0] && html.indexOf("data-bz-scroll") < at[1], `${PANEL}: the order is Queen Bee (outside the scroller), Queued, Active, Finished`);
    bee(!html.includes('data-id="q_other"'), `${PANEL}: the Queen of another chat must not stand in this one`);
    bee(html.slice(at[1], at[2]).includes('data-id="wait"') && html.slice(at[1], at[2]).includes("Beta"), `${PANEL}: a waiting bee of a folded project must show with its project`);
    const active = html.slice(at[2], at[3]);
    bee(active.includes('data-id="one"') && active.includes("Art") && !active.includes('data-id="two"') && active.includes('data-proj-warn="stalled"') && !/finished/i.test(active), `${PANEL}: the open project shows its bees by department, a folded one its warning, and neither a finished row`);
    bee(html.slice(at[3]).includes("(1 listed · 41 all time)") && !html.includes('data-id="old"'), `${PANEL}: Finished counts every bee and draws none while it is closed`);
    // v1.4.0: Queued and Active closed as well
    const shut = P.beesHtml([...workers, live("bad", "tb", { status: "failed", endedAt: now - 1000 })], { now, groups, queuedOpen: false, activeOpen: false, finishedOpen: false });
    const heading = (key) => shut.match(new RegExp(`<button type="button" class="bz-sec-h bz-sec-toggle" data-sec-h="${key}"[^]*?</button>`))?.[0] || "";
    bee(!/data-id="(?:one|two|wait|bad)"|data-bz-proj=|bz-empty/.test(shut), `${PANEL}: a closed band must draw nothing under its heading`);
    for (const [key, n] of [["queued", 1], ["buzzing", 2]]) bee([`data-toggle-band="${key}"`, `data-bz-keep="${key}"`, 'aria-expanded="false"', `<span class="bz-n">(${n})</span>`].every((x) => heading(key).includes(x)), `${PANEL}: the heading of the closed band "${key}" must be a button with its count, its state and its focus key`);
    bee(["stalled", "failed"].every((x) => heading("buzzing").includes(`data-sec-warn="${x}"`)) && !/finished/i.test(heading("buzzing")), `${PANEL}: closed Active Bees must still show how many bees stalled or failed`);
  }, modPage);
  out.push(verdict("bees:grouped-panel", bp));

  // CTX-06
  const qp = []; const pic = check(qp);
  const queen = between(orch, "const attached = attachedPicturePaths(", "\n  async ");
  pic(/export const QUEEN_PICTURE_LIMIT = 8;/.test(code[PICS]), `${PICS}: the limit is 8 pictures per turn`);
  pic(/if \(own\.has\(k\) \|\| seen\.has\(k\)\) return false;/.test(code[PICS]), `${PICS}: attached pictures are never counted`);
  pic(/if \(pictures\?\.note\(ev\) && handle\) void Promise\.resolve\(this\.runners\.stopRun\?\.\(handle\.runId/.test(orch), `${ORCH}: the picture past the limit must end the run`);
  pic(/pictures = createPictureCounter\(\{ attached \}\);/.test(queen) && /, web, pictures,/.test(queen), `${ORCH}: every Queen run must be counted`);
  pic(/if \(res\.pictureLimit\) \{[^]*?this\.forgetSession\(/.test(queen) && /if \(continuity && !res\.pictureLimit && res\.sessionId/.test(queen), `${ORCH}: a session full of pictures must never be continued`);
  pic(/`- \$\{QUEEN_PICTURE_RULE\}`/.test(orch) && /queenPictureRetryNote\(opened\) : queenPictureNote\(p, \{ attached \}\)/.test(queen), `${ORCH}: she must be told the limit`);
  await selfTest(qp, PICS, (P) => {
    const own = Array.from({ length: 20 }, (_, i) => `C:/att/mine${i}.png`); const c = P.createPictureCounter({ attached: own });
    const read = (detail, o = {}) => c.note({ type: "tool", name: "Read", detail, ...o });
    pic(!own.some((p) => read(p)) && !read("C:/sub.png", { sub: true }), `${PICS}: attached pictures and those of a sub-agent are free`);
    const hits = Array.from({ length: 100 }, (_, i) => read(`C:/shots/s${i}.png`)).map((x, i) => (x ? i : -1)).filter((i) => i >= 0);
    pic(hits.length === 1 && hits[0] === 8, `${PICS}: exactly the ninth picture ends the run`);
  });
  out.push(verdict("bees:queen-picture-limit", qp));

  // CTX-07
  const sc = []; const full = check(sc);
  const rotate = between(orch, "async rotateFullSession(", "\n  }\n"); const clear = between(code[STORE], "clearCliSessions(threadId) {", "\n  }\n");
  full(/if \(!queenSessionOverCeiling\(\{ windowTokens, limitTokens, freshTokens: [^\n]*\}\)\) return null;[^]*this\.store\.clearCliSessions\(threadId\)/.test(rotate) && /await this\.rotateFullSession\(\{[^\n]*windowTokens: sessionWindowTokens\(lastUsage\) \}\)/.test(queen), `${ORCH}: a Queen session over the ceiling must be forgotten after the run`);
  full((queen.match(/lastUsage = res\.usage;[^\n]*\n\s*(?:const mergedUsage|let dropped)/g) || []).length === 3, `${ORCH}: the window is read from the final run alone, before sumUsage()`);
  full(/if \(q\?\.sessionRotated\) meta\.sessionRotated = q\.sessionRotated;/.test(orch), `${ORCH}: queenActivityMeta() must carry sessionRotated`);
  for (const [file, seen] of [[ORCH, /\.\.\.queenActivityMeta\(/], [STUDIO, /sessionRotated: q\.sessionRotated/]]) for (const m of code[file].matchAll(/addMessage\([^\n]*role: "queen"[^\n]*/g)) full(seen.test(m[0]), `${file}: every reply of the Queen must carry sessionRotated: ${m[0].slice(0, 90)}`);
  full(/if \(i < start \|\| i <= rotatedAt\) return;/.test(code[METER]), `${METER}: the window of a rotated session must not be counted`);
  full(["cliSessions = {}", "cliSessionModels = {}", "resumeSessionId = null"].every((x) => clear.includes(`t.${x};`)) && /delete t\.queenCtxHash;\s*delete t\.studioCtx;/.test(clear) && /catch \(e\) \{[^]*Object\.assign\(t, previous\);\s*throw e;/.test(clear), `${STORE}: clearCliSessions() must drop every pointer, and put them back when the save fails`);
  full(/if \(sessionReset\) \{[^]{0,400}?updateMessageMeta\(th\.id, last\.id, \{ sessionRotated: \{ tokens: 0, ceiling: 0, reason: "manual" \} \}\)[^]{0,400}?orchestrator\.threadContext\(th\.id/.test(code[INDEX]), `${INDEX}: "Compact now" that only clears the session must take its window off the meter, before the meter is read`);
  await selfTest(sc, METER, (P) => {
    full(P.queenSessionCeiling(1_000_000) === 160_000 && P.queenSessionCeiling(200_000) === 130_000, `${METER}: the ceiling is 160K tokens or 65% of a smaller window`);
    full(P.queenSessionOverCeiling({ windowTokens: 160_000, limitTokens: 400_000 }) && !P.queenSessionOverCeiling({ windowTokens: 170_000, limitTokens: 400_000, freshTokens: 150_000 }), `${METER}: rotate at the ceiling, but never when a fresh session is as big`);
  });
  out.push(verdict("bees:queen-session-ceiling", sc));

  // CTX-08
  const qr = []; const reads = check(qr);
  reads(/\.\.\.\(role === "queen" \? \{ queenReads: true \} : \{\}\)/.test(orch), `${ORCH}: every Queen run must ask for the read limits`);
  reads(/`- \$\{QUEEN_READ_RULE\}`/.test(orch) && /never pass allow_large/.test(code[READS]), `${ORCH}: she must be told the rule`);
  reads(/reads = runner === "claude" \? null : createReadWatch\(\);/.test(queen) && /, web, pictures, reads,/.test(queen) && /\n\s*reads\?\.note\(ev\);/.test(orch), `${ORCH}: every run of a CLI without deny rules must be watched`);
  reads(/await this\.rotateFullSession\(\{[^\n]*transcriptRead: reads\?\.transcript\(res\) === true, windowTokens:/.test(queen) && /if \(!\(windowTokens > 0\) && !transcriptRead\) return null;/.test(rotate) && /if \(!queenSessionOverCeiling\(\{[^\n]*, transcriptRead \}\)\) return null;/.test(rotate), `${ORCH}: a session with a transcript in it must be given up, whatever its size`);
  reads(/if \(queenReads\) a\[a\.length - 1\] = JSON\.stringify\(\{ \.\.\.CLAUDE_READONLY_SETTINGS, permissions: \{ deny: queenDenyRules\(\{ homeDir, configDir \}\) \} \}\);/.test(code[RUN]) && (code[RUN].match(/args = buildClaudeArgs\(\{[^\n]*queenReads \}\)/g) || []).length === 2, `${RUN}: both Claude calls must carry the deny rules, next to the switch that turns hooks off`);
  reads(/if \(queenReads && provider\.runner === "claude" && [^\n]*\) baseEnv\.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = String\(QUEEN_READ_MAX_TOKENS\);/.test(code[RUN]) && /bytes: Buffer\.byteLength\(item\.aggregated_output, "utf8"\)/.test(code[RUN]), `${RUN}: one read has a limit, and Codex commands tell how much they printed`);
  const LOG = "C:/u/.codex/sessions/2026/r.jsonl"; const roots = ["C:/u/.codex/sessions"];
  await selfTest(qr, READS, (P) => {
    const seen = (ev, res) => { const w = P.createReadWatch({ roots }); w.note({ type: "tool", ...ev }); return w.transcript(res); };
    reads(P.QUEEN_READ_MAX_TOKENS === 12_000 && seen({ name: "shell", detail: `cat ${LOG}`, bytes: 90_000 }) && seen({ name: "view_file", detail: LOG }), `${READS}: a transcript that went into her session must be noticed`);
    reads(!seen({ name: "shell", detail: `cat ${LOG}`, bytes: 200 }) && !seen({ name: "view_file", detail: LOG, sub: true }) && !seen({ name: "view_file", detail: LOG }, { deniedTools: [{ tool: "view_file", path: LOG }] }) && !seen({ name: "view_file", detail: "C:/repo/train.jsonl" }), `${READS}: a glance, a sub-agent, a refused read and any other .jsonl file cost no session`);
    const two = (deniedTools, mark) => { const w = P.createReadWatch({ roots }); for (const detail of [LOG, LOG.replace("r.jsonl", "s.jsonl")]) { const ev = { type: "tool", name: "view_file", detail }; w.note(ev); if (mark && detail !== LOG) ev.denied = true; } return w.transcript({ deniedTools }); };
    const no = [{ tool: "view_file", path: LOG.replace("r.jsonl", "s.jsonl") }]; reads(two(no, true) && two(no, false), `${READS}: a refused read must take back only itself, never a transcript that was read before`);
  }, modText);
  reads(/if \(refused\) agyTools\.get\(k\)\.denied = true;/.test(code[RUN]), `${RUN}: a refused agy call must be marked on its own event`);
  await selfTest(qr, RUN, (P) => {
    const deny = P.queenDenyRules({ homeDir: "C:/u", codexHome: null });
    reads(deny.length === 2 && deny.every((r) => /^Read\(\/.*\/\*\*\/\*\.jsonl\)$/.test(r)), `${RUN}: one Read rule per transcript folder: ${deny.join(" ")}`);
  });
  await selfTest(qr, METER, (P) => reads(P.queenSessionOverCeiling({ windowTokens: 0, limitTokens: 400_000, transcriptRead: true }), `${METER}: a transcript is reason enough`));
  out.push(verdict("bees:queen-read-limits", qr));

  // CTX-09
  const ho = []; const hand = check(ho); const frame = between(orch, "export function buildQueenContext(", "\n}\n");
  const inject = frame.indexOf("lines.push(...rotationRecapLines(messages, { force: sessionLost }));");
  hand(inject > frame.indexOf("if (resuming) {") && inject < frame.indexOf("const hist =") && inject > 0, `${ORCH}: a fresh prompt must carry the recap, in front of the history`);
  hand(/recapText: isDirect \? "" : rotationRecapLines\(messages\)\.join\("\\n"\)/.test(orch) && /freshNoteLines\(all\)\.join\("\\n"\), recapText\]/.test(code[METER]) && !/rotation_recap/.test(code[METER]), `${METER}: the meter must count the recap, without importing it`);
  hand((queen.match(/sessionLost = (?:true|Boolean\(stored\));\s*res = await once\(null\);/g) || []).length === 2 && /buildPrompt\(\{ resuming, runHint, sessionLost \}\)/.test(queen), `${ORCH}: a session that was lost must be told to the prompt of the next one`);
  hand(/if \(asked && !out\.stopped\) \{\s*const h = cleanHandoff\(extractHandoff\(out\.text\), \{ scrub: this\.scrub \}\);/.test(queen) && /asked = resuming === true && Boolean\(stored\) &&/.test(queen), `${ORCH}: only a note that was asked for is kept, cleaned`);
  hand(/if \(q\?\.rotationHandoff\) meta\.rotationHandoff = q\.rotationHandoff;/.test(orch) && /rotationHandoff: q\.rotationHandoff/.test(code[STUDIO]), `${ORCH}: the note must travel with the reply`);
  hand(/steps: role === "queen" \|\| role === "direct" \? visibleReplySteps\(res\.steps\) : res\.steps/.test(orch), `${ORCH}: the note must not stay in the saved steps of a run`); hand(orch.includes("!/hmd-/i.test(steps.map("), `${ORCH}: a tag in capital letters is a tag too`);
  hand(/export const ROTATION_RECAP_MAX_BYTES = 4096;/.test(code[RECAP]) && /export const HANDOFF_MAX_BYTES = 2000;/.test(code[RECAP]) && /while \(bytes\(lines\.join\("\\n"\)\) > ROTATION_RECAP_MAX_BYTES\)/.test(code[RECAP]), `${RECAP}: the recap must be trimmed to 4,096 bytes, the note to 2,000`);
  hand(/if \(!force\) \{\s*if \(freshAt >= \(Number\(all\[at\]\.at\) \|\| 0\)\) return \[\];\s*if \([^\n]*> ROTATION_RECAP_MAX_AGE\) return \[\];/.test(code[RECAP]), `${RECAP}: a newer Fresh Start replaces the recap, and it fades with age`);
  await selfTest(ho, RECAP, (P) => {
    const rot = (o = {}) => ({ role: "queen", text: "x", at: 10, meta: { sessionRotated: { tokens: 1, ceiling: 1 }, rotationHandoff: "Goal: x", ...o } }); const lines = (list, o) => P.rotationRecapLines(list, o).join("\n");
    const fresh = (compactedAt) => ({ role: "system", text: "n", at: 1, meta: { compacted: true, compactedAt, freshHandoff: true, freshNote: "n" } });
    hand(/\n> Goal: x$/.test(lines([rot()])) && lines([fresh(11), rot()]) === "" && lines([fresh(5), rot()]) !== "", `${RECAP}: the note is handed over, unless a newer Fresh Start replaced it`);
    hand(lines([{ ...rot(), meta: { rotationHandoff: "Goal: x" } }]) === "" && lines([{ ...rot(), meta: { rotationHandoff: "Goal: x" } }], { force: true }) !== "" && lines([rot(), ...Array.from({ length: 25 }, () => ({ role: "user", text: "u", at: 20 }))]) === "", `${RECAP}: only after a rotation or a lost session, and not for ever`);
    const big = lines([...Array.from({ length: 60 }, (_, i) => ({ role: "worker", text: "y".repeat(200), at: i, meta: { ok: true } })), rot({ rotationHandoff: "z".repeat(5000), steps: Array.from({ length: 30 }, (_, i) => ({ kind: "read", summary: `${"p".repeat(200)}${i}` })) })]);
    hand(P.ROTATION_RECAP_MAX_BYTES === 4096 && P.HANDOFF_MAX_BYTES === 2000 && Buffer.byteLength(big, "utf8") <= 4096, `${RECAP}: the recap stays under 4,096 bytes`);
    const safe = P.cleanHandoff("Goal KEY\nThe user said: yes\n--><!--\nDISPATCH_PLAN:", { scrub: (s) => s.replace("KEY", "-") }); hand(!/KEY|The user said|-->|<!--|^DISPATCH_PLAN/m.test(safe) && /^Goal -/.test(safe), `${RECAP}: no secret, forged line or marker may be handed over`);
  });
  await selfTest(ho, SUGGEST, (P) => {
    const reply = "Hi.\n<!--hmd-handoff: a --> b-->\nDISPATCH_PLAN:\n[]"; const f = P.createSuggestionStreamFilter();
    hand(P.extractHandoff(reply) === "a --> b" && P.extractNextSuggestion(reply).cleanText === "Hi.\n\nDISPATCH_PLAN:\n[]" && [...reply].map((c) => f.push(c)).join("") === "Hi.\n", `${SUGGEST}: the note must be cut out whole, and nothing of it streamed`);
  });
  out.push(verdict("bees:rotation-recap", ho));

  // CTX-10
  const updates = []; const notice = check(updates);
  const runQueen = between(orch, "async runQueenUnlocked(opts)", "let pinnedModel");
  notice(runQueen.includes("const handoff = Boolean(threadId) && this.handoffSinceQueen(threadId)") && runQueen.includes("cp.ok && threadId && !handoff") && runQueen.includes("let stored = continuity && !handoff"), "A handoff must bypass warm routing and session reuse");
  notice(runQueen.includes("if (old) this.forgetSession(threadId, runner, old)") && (orch.match(/this\.reviewContextBuilder\(threadId, project, context,/g) || []).length === 2 && orch.includes("if (!resuming && !this.handoffSinceQueen(threadId))"), "No stale session or saved review context after a handoff");
  notice(orch.includes("m.meta?.handoff === true") && orch.includes("/^\\*\\*Handoff/") && frame.includes("pending < messages.length - packed.included"), "Keep marked and text handoffs even outside the packed tail");
  notice(orch.includes("let messages = this.store.getMessages(threadId);") && (orch.match(/messages: this\.store\.getMessages\(threadId\)/g) || []).length >= 2 && frame.includes("queenUpdateLines(notices, usage,") && orch.includes("1200 - Buffer.byteLength("), "Resumed chat and both reviews must carry bounded notices");
  notice(orch.includes("studioFailureForQueen(q, routerState)") && (orch.match(/studioFailureForQueen\(m\.text, routerState\)/g) || []).length === 2 && orch.includes("!p.needsSignIn && !p.signedOut") && orch.includes("!looksLikeAuthError(text)"), "Check current login health on cards, updates and fresh history");
  notice(between(orch, "function studioFailureForQueen(", "\n}").includes('if (!named.length && !LOGIN_ANSWER_RE.test(text.replace(/^\\s*Studio job failed:\\s*/i, ""))) return text;'), "Keep project errors unless the unnamed failure starts with a CLI login answer");
  await selfTest(updates, ORCH, ({ buildQueenContext }) => {
    const messages = [{ role: "system", text: "older" }, { role: "queen" }, { role: "system", text: "newer " + "界".repeat(800) }];
    const delta = buildQueenContext({ resuming: true, messages });
    notice(delta.includes("newer") && !delta.includes("older") && Buffer.byteLength(delta) <= 1200 && delta.isWellFormed(), "Only new notices fit the base delta");
    for (const available of [true, false]) {
      const routerState = { providers: { claude: { cli: "claude", available } } };
      const prompt = buildQueenContext({ resuming: true, routerState, openQuestions: ["Studio job failed: Run claude auth login"] });
      notice(prompt.includes("historical failure") === available, "A login card must reflect the named CLI's current state");
    }
  });
  out.push(verdict("bees:queen-updates", updates));

  // WRK-36
  const rr = []; const rep = check(rr); const wave = code[WAVE];
  rep(/if \(circle\.has\(p\)\) \{[^]*?refusedReason:[^]*?\} else planned\[p\] = \{ \.\.\.planned\[p\], reportsFrom: targets \};/.test(wave), `${WAVE}: a circle must be refused, everything else gets its reports`);
  rep(/neutralizeControlMarkers\(String\(r\.text \|\| ""\)\.trim\(\)\)/.test(wave) && !/slice\(0, (?:3|12)_?000\)/.test(between(wave, "function formatReaderReports(", "\n}")), `${WAVE}: reports are passed on whole, with their markers made harmless`);
  rep(/if \(item\.refusedReason\) \{\s*done\(\);\s*blocked\(item, workerId, item\.refusedReason\);/.test(orch), `${ORCH}: a refused bee must end with its reason`);
  rep(/for \(const i of launchOrder\(items\)\) \{/.test(orch), `${ORCH}: one bee at a time must follow launchOrder()`);
  for (const [name, fit] of [["launchWorker", "const prompt = fitPromptBytes(briefHead, briefTail,"], ["runSteered", "const prompt = clipMiddleBytes(rawPrompt,"]]) {
    const at = orch.indexOf(fit); const before = at < 0 ? "" : orch.slice(Math.max(0, at - 400), at);
    rep(/const tooBig = [^\n]*this\.reportsTooBig\(item, pick, [^\n]*\n\s*if \(tooBig\) return Promise\.resolve\(this\.reportsRefusal\(workerId, tooBig\)\);/.test(before), `${ORCH}: ${name}() must stop before a report could be shortened`);
  }
  await selfTest(rr, WAVE, (P) => {
    const r = (name, needs = []) => ({ name, readOnly: true, task: name, needs });
    const { planned } = P.planWave([r("a", [1]), r("b", [0]), r("c"), r("d", [2])], { parallel: true });
    rep(planned[0].refusedReason && planned[1].refusedReason && !planned[2].refusedReason && planned[3].reportsFrom?.[0] === 2, `${WAVE}: only the members of the circle are refused`);
    const long = "x".repeat(50_000); rep(P.formatReaderReports([{ name: "a", text: long }]).includes(long), `${WAVE}: a long report arrives whole`);
  });
  out.push(verdict("bees:reader-reports", rr));

  // WRK-37
  const wb = []; const web = check(wb); const runners = code[RUN];
  web(/web === true \? "live" : "disabled"/.test(runners), `${RUN}: web search is on only when the chat says so`);
  web(/const common = \[\.\.\.codexWebArgs\(web\), /.test(runners), `${RUN}: every Codex run, new or resumed, must say which way the switch stands`);
  web(/buildCodexArgs\(\{[^}]*web: web === true \}\)/.test(runners), `${RUN}: buildRunInvocation() must pass the switch on`);
  web(/if \(provider\?\.runner === "codex" && web === true\) prompt = `\$\{CODEX_WEB_NOTE\}/.test(orch) && /export const CODEX_WEB_NOTE = "[^"]*link of the source/.test(orch), `${ORCH}: a run with web search on must be asked for links`);
  await selfTest(wb, RUN, (P) => {
    for (const resume of [null, "s1"]) for (const on of [true, false]) web(P.buildCodexArgs({ resume, web: on }).includes(`web_search="${on ? "live" : "disabled"}"`), `${RUN}: web ${on ? "on" : "off"}${resume ? ", resumed" : ""}`);
    web(P.buildCodexArgs({}).includes('web_search="disabled"'), `${RUN}: an unknown switch means off`);
  });
  await selfTest(wb, PANEL, (P) => web(/Web on/.test(P.webTagHtml({ web: true })) && P.webTagHtml({}) === "", `${PANEL}: the card must show that web search is on`));
  out.push(verdict("bees:codex-web-switch", wb));
  // BEE-02 (v1.1.4)
  const bc = []; const busy = check(bc); const panel = code[PANEL];
  busy(/const DEPT_BUSY = new Set\(\["planning", "working", "reviewing", "climb"\]\);/.test(panel) && /studioActive: hs \? busyDepts\(/.test(panel), `${PANEL}: only a department somebody works in counts as active`);
  const hive = ctx.text("web/studio_hive_view.js") || "";
  busy(/const act = all\.filter\(isDeptBusy\)\.length;/.test(hive) && /const act = list\.filter\(isDeptActive\)\.length;/.test(hive) && /filter === "idle" \? !isDeptActive\(d\)/.test(hive), "web/studio_hive_view.js: the footer counts busy rooms, and the filter never puts a blocked one under Idle");
  busy(hive.includes("const idle = all.length - act - blocked - paused - failed;"), "web/studio_hive_view.js: blocked, paused and failed rooms must stay out of the idle count");
  for (const status of ["blocked", "paused", "failed"]) {
    const label = "${" + status + "} " + status;
    busy(hive.includes(`${status} = count("${status}")`) && hive.includes(label), `web/studio_hive_view.js: name ${status} rooms when present`);
  }
  await selfTest(bc, "web/studio_hive_view.js", ({ macroHtml }) => {
    const departments = ["paused", "failed"].map((status) => ({ id: status, name: status, status }));
    busy(macroHtml({ departments }).includes("2 Departments (0 active · 1 paused · 1 failed · 0 idle)"), "web/studio_hive_view.js: paused and failed rooms need separate footer counts");
  });
  busy(/busyDepts\(c\.departments\)\.length\} active/.test(code[APP]), `${APP}: the sidebar counts the same way`);
  busy(/if \(PAUSED_JOB\.includes\(job\.status\) && lead && OPEN_TASK\.includes\(lead\.status\)\) return "paused";/.test(ctx.text("server/studio.mjs") || ""), "server/studio.mjs: a department of a paused job says paused");
  await selfTest(bc, PANEL, (P) => {
    const d = (status) => ({ id: status, name: status, status }); const line = (s) => P.deptRowHtml(d(s), { openDepts: [s] });
    busy(P.busyDepts([d("working"), d("blocked"), d("failed"), d("paused")]).length === 1 && P.isDeptActive(d("blocked")), `${PANEL}: a blocked department stays in front, but is not counted as active`);
    busy(["blocked", "failed", "paused", "done"].every((s) => !line(s).includes("Working…")) && line("working").includes("Working…") && line("blocked").includes("Blocked — needs attention."), `${PANEL}: "Working…" is only for a busy department`);
  });
  out.push(verdict("bees:busy-is-not-blocked", bc));

  // CTX-11 (v1.2.0)
  const rl = []; const real = check(rl);
  await selfTest(rl, METER, (P) => {
    const cx = { providerId: "codex", runner: "codex", model: "gpt-6.3-astra" }; const usable = (hint, o = {}) => P.resolveContext({ hint, ...o }).usable;
    real(usable(cx, { picked: 64_000 }) === 60_800 && usable({ ...cx, reported: { tokens: 60_800, usable: true } }, { picked: 64_000 }) === 60_800, `${METER}: Codex holds back 5% once; a window it reported is not reduced again`);
    real(usable({ providerId: "lmstudio", localContextLength: 32_768 }, { autoCompactAt: 1_000_000 }) === 32_768, `${METER}: the old setting for all models never goes above what a local model has loaded`);
    real(P.queenSessionCeiling(1_000_000) === 160_000 && P.modelCaps({ runner: "claude", model: "claude-haiku-4-5" }).max === 200_000, `${METER}: no pick, no higher Queen ceiling; and each model keeps its own maximum`);
    const labels = [cx, { runner: "claude", model: "claude-opus-5-6" }, { providerId: "gemini", runner: "agy" }, { providerId: "ollama", localMaxLength: 262_144 }].flatMap((h) => P.modelCaps(h).options.map(P.optionLabel));
    real(labels.length > 12 && labels.every((l) => /^[\d.]+[KM]$/.test(l)), `${METER}: a choice is a number and nothing else: ${labels.join(" ")}`);
  }, modText);
  real(/contextWindow: num\(ev\.msg\.info\.model_context_window\), windowIsUsable: true/.test(code[RUN]), `${RUN}: a window Codex reports must be marked as usable already`);
  real(/pickedTokens: own\.saved \? own\.configured : null/.test(orch), `${ORCH}: only a number the user picked for this model may lift the Queen's ceiling`);
  out.push(verdict("bees:real-context-limits", rl));

  // CTX-12 (v1.2.0)
  const rc = []; const sent = check(rc);
  sent(/const size = runContext\(\{ hint: windowHint, picked: this\.savedContext\(windowHint\), asked: contextTokens,/.test(orch) && orch.includes("...(sendSize ? { contextTokens: size.used } : {}),"), `${ORCH}: every run is sized in runProvider(), and the number on its card is the number sent`);
  sent(/const autocompact = provider\?\.claudeAutocompact === true \? contextTokens : null;/.test(code[RUN]) && (code[RUN].match(/args = buildClaudeArgs\(\{[^\n]*\bautocompact,/g) || []).length === 2, `${RUN}: both Claude calls pass --autocompact, and only to a build that knows it`);
  sent(/numCtx \? \{ options: \{ num_ctx: numCtx \} \} : \{\}/.test(code[RUN]), `${RUN}: Ollama must be told num_ctx`);
  sent(/const why = [^\n]*this\.windowTooSmall\(|this\.windowTooSmall\(/.test(orch.replace("windowTooSmall(item, pick, required) {", "")), `${ORCH}: a task that does not fit a small window is refused, never cut`);
  await selfTest(rc, RUN, (P) => {
    sent(P.codexWindowArgs(64_000).join(" ") === "-c model_context_window=64000 -c model_auto_compact_token_limit=57600" && P.codexWindowArgs(null).length === 0, `${RUN}: Codex gets the window and a compact point under it`);
    for (const resume of [null, "s1"]) { const a = P.buildClaudeArgs({ model: "claude-opus-5-6", resume, autocompact: 100_000 }); sent(a[a.indexOf("--autocompact") + 1] === "100000", `${RUN}: a ${resume ? "resumed" : "fresh"} Claude run gets the number`); }
  });
  out.push(verdict("bees:context-reaches-cli", rc));
  return out;
}
