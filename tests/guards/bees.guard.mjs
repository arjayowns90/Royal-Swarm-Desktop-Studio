// Mechanism: Workers and Data & Isolation, v2.14.0 — the four bands of the Bees panel (BEE-01), 8 pictures per Queen turn (CTX-06),
// readers that wait for readers (WRK-36) and Astra's web switch (WRK-37). See docs/DESIGN_RULES.md.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "bees",
  mechanism: "Workers",
  rules: ["bees:grouped-panel", "bees:queen-picture-limit", "bees:reader-reports", "bees:codex-web-switch"],
};

const ORCH = "server/orchestrator.mjs"; const PICS = "server/queen_pictures.mjs"; const WAVE = "server/wave_planner.mjs"; const RUN = "server/runners.mjs";
const PANEL = "web/bees_panel.js"; const APP = "web/app.js"; const STORE = "server/state_store.mjs"; const CSS = "web/styles.css";
const mod = (ctx, rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
const between = (s, from, to) => { const i = s.indexOf(from); const j = i < 0 ? -1 : s.indexOf(to, i + from.length); return j < 0 ? "" : s.slice(i, j); };

export async function run(ctx) {
  const out = [];
  const code = Object.fromEntries([ORCH, PICS, WAVE, RUN, PANEL, APP, STORE].map((f) => [f, stripJsComments(ctx.text(f) || "")]));
  const orch = code[ORCH];
  const check = (list) => (ok, detail) => { if (!ok) list.push(detail); };
  const selfTest = async (list, file, fn) => { try { await fn(await mod(ctx, file)); } catch (e) { list.push(`${file}: self-test failed: ${e?.message || e}`); } };

  // BEE-01
  const bp = []; const bee = check(bp);
  bee(/groups: beesGroups\(\) \}\)/.test(code[APP]) && /beesView\.follow\(pid\);/.test(code[APP]), `${APP}: the panel must be drawn by project, and the open chat's project must open`);
  bee(/let beesFinishedOpen = localStorage\.getItem\("hmd_bees_finished"\) === "1";/.test(code[APP]), `${APP}: Finished Bees must start closed`);
  bee(/if \(S\.st && beeWarnKey\(liveBees\(\), now\) !== beesWarned\) renderBees\(\);/.test(code[APP]), `${APP}: a folded project must show a stall without waiting for the next event`);
  bee(/pid === active \|\| \(band === "active" && pinned\.has\(pid\)\)/.test(code[PANEL]), `${PANEL}: a pinned project must stay open`);
  bee(/if \(bees\) state\.droppedBees = \(Number\(state\.droppedBees\) \|\| 0\) \+ bees;/.test(code[STORE]) && /kv: \["droppedBees"\]/.test(code[STORE]), `${STORE}: a dropped record must stay in the running total, and the total must be saved`);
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
    bee(html.slice(at[3]).includes("(41)") && !html.includes('data-id="old"'), `${PANEL}: Finished counts every bee and draws none while it is closed`);
  });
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
  return out;
}
