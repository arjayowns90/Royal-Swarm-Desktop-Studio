// v1.1.1 (WRK-40): a small edit runs the checks of the files it changed and makes at most 4 proof pictures. The full
// suites belong to a release. Pure text and resolver checks: no server, no child process.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as D from "../server/design_rules.mjs";
import { WORKER_SPEED_RULES, buildQueenContext } from "../server/orchestrator.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");

describe("v1.1.1 scoped checks", () => {
  test("AGENTS.md: matching rules only, and each check tied to what changed", () => {
    const md = read("AGENTS.md");
    assert.doesNotMatch(md, /read `docs\/DESIGN_RULES\.md` in full/, "nobody has to load the whole rule book for one edit");
    assert.match(md, /only the matching `## Mechanism:` section of `docs\/DESIGN_RULES\.md`/);
    assert.doesNotMatch(md, /`cargo test` \(in `src-tauri\/`\) after every change/);
    const line = (start) => md.split("\n").find((l) => l.startsWith(`- ${start}`)) || "";
    assert.match(line("Always:"), /node scripts\/run_guards\.mjs[^]*node --test/);
    assert.match(line("`web/*.js` changed:"), /tdz_audit\.mjs/);
    assert.match(line("Rust, WebView2, Win32, layout, Browser, or CSS changed:"), /v131_gpu_design_rules\.test\.mjs/);
    assert.match(line("`src-tauri/` changed:"), /cargo test/);
    assert.match(line("`tests/guards/` or `docs/DESIGN_RULES.md` changed:"), /guards_mutation\.test\.mjs/);
    assert.match(line("Full suites"), /npm test[^]*test:all[^]*releases? or when explicitly requested/);
    for (const ban of ["CS_DROPSHADOW", "WS_POPUP", "SetWindowRgn", "WM_NCACTIVATE", "WM_NCPAINT", "Input.synthesizePinchGesture", "webview_args()", "npm run release:build"]) assert.ok(md.includes(ban), ban);
  });

  test("WRK-08 is a release checklist, with its reach unchanged", () => {
    const r = D.parseDesignRules(read("docs/DESIGN_RULES.md")).rules.find((x) => x.id === "WRK-08");
    assert.match(r.rule, /^Before shipping a release, not after every edit:/);
    assert.deepEqual([r.appliesTo, r.guard], [["src-tauri/**", "web/**", "server/**", "scripts/**"], "MANUAL"]);
    assert.match(r.rule, /cargo test[^]*(?:`src-tauri\/` changed|before a release)/);
    assert.match(r.rule, /never commit personal usernames, local user paths or private repository names/);
  });

  test("every coding bee hears the picture limit and the scope of whole-project checks", () => {
    assert.match(WORKER_SPEED_RULES, /\n- Proof pictures: only when the task asks for visual proof, and then at most 4 full-window screenshots in total \(2 are usually enough\)\. Never write zoom, crop or contact-sheet scripts to make more\./);
    assert.match(WORKER_SPEED_RULES, /\n- Whole-project checks \(another language's full test run, mutation or tier suites, or a checkout of an older commit as baseline\) only when your change touches that part or the task explicitly asks\./);
  });

  test("the Queen asks for visual proof only when the change can be seen", () => {
    const ctx = buildQueenContext({ protocol: "normal", routerState: { providers: {}, order: [] }, messages: [] });
    const text = typeof ctx === "string" ? ctx : JSON.stringify(ctx);
    assert.match(text, /Visual proof: ask a bee for it only when the change is visible[^]*at most 4 full-window screenshots \(2 are usually enough\)[^]*reuse pictures a bee already made/);
    assert.match(text, /Speed & focus: for small or medium scoped fixes/);
  });

  test("the rule limit of a brief never drops a MANUAL rule: no guard would catch what the bee was not told", () => {
    const rule = (id, guard) => `### ${id}: T\n- Applies-To: web/a.css\n- Guard: ${guard}\n- Rule: r`;
    const doc = ["## Mechanism: Workers", ...Array.from({ length: 20 }, (_, i) => rule(`WRK-${i + 1}`, `workers:c${i}`)), rule("WRK-99", "MANUAL")].join("\n");
    const ids = D.matchRules(D.parseDesignRules(doc), { paths: ["web/a.css"], text: "" }).rules.map((r) => r.id);
    assert.equal(ids.length, 16); assert.ok(ids.includes("WRK-99"), ids.join()); assert.equal(ids[0], "WRK-1", "still in the order of the document");
  });
});
