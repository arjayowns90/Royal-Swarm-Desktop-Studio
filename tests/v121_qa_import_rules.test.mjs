// v1.2.1 QA fixes, wave 3: Antigravity titles that were cut off or hold an emoji, one damaged log in the Import list, slow or wrong
// matching of design rules, and release tags with anything around them.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { gitPreflight } from "../scripts/publish_release.mjs";
import { readAgyAnnotation } from "../server/agy_metadata.mjs";
import { loadChatFile, readPbtxtTitle, scanImportableChats, tsOf, unescapeProtoString } from "../server/chat_import.mjs";
import * as D from "../server/design_rules.mjs";
import { pathInScope } from "../server/hill_climb.mjs";
import { tempDir } from "./temp_dirs.mjs";

const uuid = (kind, i) => `${kind}0000000-1111-4222-8333-${String(i).padStart(12, "0")}`;
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };

// ==== F-09, F-10, F-11: import ====
describe("import", () => {
  test("F-09: an annotation that was cut off anywhere inside a quoted title is not archived", async () => {
    const dir = tempDir("rsds-v121-note-"); const id = uuid("a", 1); const file = path.join(dir, "annotations", `${id}.pbtxt`); const read = async (text) => { write(file, text); return readAgyAnnotation(dir, id); };
    for (const q of ['"', "'"]) { const text = `title:${q}say archived:true \\\\ \\${q} and archived:true \\n more`; for (let n = 7; n <= text.length; n++) assert.deepEqual(await read(text.slice(0, n)), { state: "present", archived: false }, text.slice(0, n)); }
    assert.equal((await read('title:"a \\\\" archived:true')).archived, true); assert.equal((await read('archived:true title:"cut \\')).archived, true); assert.equal((await read('title:"x archived:true" archived:false')).archived, false);
  });
  test("F-10: signs outside the first 65,536 stay whole, raw or escaped", () => {
    for (const s of ["Fix 🐝 bug", "𠮷野家", "é ü 日本", "👩‍👩‍👧 end", "🐝"]) assert.equal(unescapeProtoString(s), s);
    assert.equal(unescapeProtoString("Fix \\360\\237\\220\\235 \\xF0\\x9F\\x90\\x9D 🐝\\n\\\"\\🐝"), 'Fix 🐝 🐝 🐝\n"🐝'); assert.equal(unescapeProtoString("a\ud83d"), "a\ufffd"); assert.equal(unescapeProtoString("end\\"), "end");
    assert.equal(readPbtxtTitle(write(path.join(tempDir("rsds-v121-title-"), "a.pbtxt"), 'title:"Fix 🐝 bug in grid" last:{}')), "Fix 🐝 bug in grid");
  });
  test("F-11: a time that is no text and no number is no time", () => {
    for (const v of [{ toString: 1 }, { valueOf: 1 }, {}, [], ["2026-12-20"], true, null, undefined, "", "soon", NaN, Infinity, -1, 0]) assert.equal(tsOf(v), null, JSON.stringify(v));
    assert.equal(tsOf("2026-12-20T10:00:00Z"), Date.UTC(2026, 11, 20, 10)); assert.equal(tsOf(1_797_000_000), 1_797_000_000_000); assert.equal(tsOf(1_797_000_000_000), 1_797_000_000_000);
  });
  test("F-11: one damaged log never ends the Import list", async () => {
    const homeDir = tempDir("rsds-v121-home-"); const bad = { toString: 1 }; const root = path.join(homeDir, ".claude", "projects", "demo");
    const rows = (id, over = {}, over2 = {}) => [{ type: "user", sessionId: id, timestamp: "2026-12-20T10:00:00Z", entrypoint: "cli", message: { role: "user", content: `hello ${id.slice(-2)}` }, ...over }, { type: "assistant", sessionId: id, timestamp: "2026-12-20T10:00:01Z", message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, ...over2 }];
    const put = (id, list) => write(path.join(root, `${id}.jsonl`), `${list.map((r) => JSON.stringify(r)).join("\n")}\n`);
    const good = [1, 2, 3].map((i) => uuid("a", i)); for (const id of good) put(id, rows(id)); const odd = uuid("b", 1); put(odd, rows(odd, { timestamp: bad }));
    [{ cwd: bad }, { message: bad }, { message: { role: bad, content: bad } }, { uuid: bad, parentUuid: bad }, { message: { role: "user", content: [{ type: "text", text: bad }, bad, null] } }, { isMeta: bad, version: bad, gitBranch: bad }].forEach((o, i) => put(uuid("c", i), rows(uuid("c", i), o, { timestamp: bad })));
    ["custom-title", "summary", "ai-title"].forEach((type, i) => put(uuid("d", i), [{ type, title: bad, customTitle: bad, summary: bad, aiTitle: bad, timestamp: bad }, ...rows(uuid("d", i))]));
    const { chats } = await scanImportableChats({ homeDir, sources: ["claude"] }); const ids = chats.map((c) => c.id); for (const id of [...good, odd]) assert.ok(ids.includes(id), id);
    assert.match(chats.find((c) => c.id === odd).title, /hello 01/); assert.equal((await loadChatFile({ source: "claude", root: path.dirname(root), file: path.join(root, `${odd}.jsonl`), stem: odd })).messages.length, 2);
  });
  test("F-11: a title that cannot be read is shown as an untitled chat", async (t) => {
    const homeDir = tempDir("rsds-v121-title-"); const id = uuid("a", 1); write(path.join(homeDir, ".claude", "projects", "demo", `${id}.jsonl`), `${JSON.stringify({ type: "user", sessionId: id, timestamp: "2026-12-20T10:00:00Z", entrypoint: "cli", message: { role: "user", content: "hello" } })}\n`);
    const real = String.prototype.slice; t.after(() => { String.prototype.slice = real; }); // the last step of every title: .slice(0, 200)
    String.prototype.slice = function (a, b) { if (a === 0 && b === 200 && /hello/.test(this)) throw new Error("damaged"); return real.call(this, a, b); };
    const { chats } = await scanImportableChats({ homeDir, sources: ["claude"] }); String.prototype.slice = real; assert.deepEqual(chats.map((c) => c.title), ["Untitled chat"]);
  });
});

// ==== F-12 to F-16: design rules ====
const quick = (fn, label, ms = 400) => { const t0 = performance.now(); const r = fn(); const took = performance.now() - t0; assert.ok(took < ms, `${label}: ${took.toFixed(0)} ms`); return r; };
const doc = (...rules) => D.parseDesignRules(rules.map(([id, files], i) => `## Mechanism: Name ${i}\n### ${id}: title\n- Applies-To: ${files}\n- Guard: g:c\n- Rule: r.`).join("\n"));

describe("design rules", () => {
  test("F-12: the instruction itself is no reason, a real one behind it still counts", () => {
    const brief = D.resolveDesignRulesForTask({ parsed: doc(["A-1", "x.mjs"]), item: { taskType: "fix", owns: ["x.mjs"], task: "" } }).block; const line = brief.split("\n").find((l) => l.includes(D.NO_NEW_GUARD_MARK)); assert.ok(line);
    for (const s of [line, brief, `${D.NO_NEW_GUARD_MARK} <why>`, `${D.NO_NEW_GUARD_MARK} **\`<WHY>\`**.`, `${D.NO_NEW_GUARD_MARK} <why>\`!;`, `${D.NO_NEW_GUARD_MARK} \`.`, D.NO_NEW_GUARD_MARK, "", null]) assert.equal(D.noNewGuardReason(s), "", String(s));
    assert.equal(D.noNewGuardReason(`${line}\nDone.\n${D.NO_NEW_GUARD_MARK} one typo in a label`), "one typo in a label"); assert.equal(D.noNewGuardReason(`\`${D.NO_NEW_GUARD_MARK} a one-off, see <why> in the notes.\``), "a one-off, see <why> in the notes.");
  });
  test("F-13: long runs of the same sign take no time", () => {
    const N = 200_000; quick(() => D.extractPaths(`a/${".".repeat(N)}x`), "dots in a path"); assert.deepEqual(quick(() => D.extractPaths(`see web/app.js${".,;:)".repeat(N / 5)} and x`), "signs behind a path"), ["web/app.js"]);
    for (const head of ["### A-1:", "## Mechanism:"]) quick(() => D.parseDesignRules(`## Mechanism: M\n${head} x${" ".repeat(N)}y`), head); quick(() => D.noNewGuardReason(`${D.NO_NEW_GUARD_MARK} ${"_".repeat(N)}x`), "underscores"); quick(() => D.noNewGuardReason(`${D.NO_NEW_GUARD_MARK} ${"`".repeat(N)}<why`), "marks in front");
    assert.equal(quick(() => D.normalizeRulePath(`a${"/".repeat(N)}x`), "slashes"), "a/x"); quick(() => D.parseBuilderCards(`## Card: x${" ".repeat(N)}y`), "card");
    for (const [a, b] of [[".\\Web\\App.js\\", "web/app.js"], ["a//b///", "a/b"], ["//srv/x", "/srv/x"], ["/", ""], ["./", ""], [null, ""]]) assert.equal(D.normalizeRulePath(a), b); const p = D.parseDesignRules("## Mechanism:  My Name \t\n### GPU-00:   A title  \n## Mechanism: \n### B-1:  "); assert.deepEqual([p.mechanisms.map((m) => m.name), p.rules.map((r) => [r.id, r.title])], [["My Name"], [["GPU-00", "A title"]]]);
  });
  test("F-14: patterns full of wildcards take no time", () => {
    assert.equal(quick(() => D.pathMatchesGlob(`${"a/".repeat(30)}b`, `${"**/".repeat(10)}c`), "folders"), false); assert.equal(quick(() => D.pathMatchesGlob("a".repeat(40), `${"*a".repeat(12)}b`), "stars"), false); assert.equal(quick(() => D.pathMatchesGlob(`${"a/".repeat(30)}c`, `${"**/".repeat(10)}c`), "a match"), true);
    quick(() => D.globToRegExp(`${"*a?".repeat(300)}b`).test("a".repeat(4000)), "very long", 1500); assert.equal(pathInScope("server/x/y.mjs", ["server/**/*.mjs"]), true); assert.equal(pathInScope("server/y.css", ["server/**/*.mjs"]), false);
  });
  test("F-14: they still mean the same as the pattern they were before", () => {
    const old = (glob) => { const g = D.normalizeRulePath(glob); let out = ""; for (let i = 0; i < g.length; i++) { const c = g[i]; if (c === "*" && g[i + 1] === "*") { if (g[i + 2] === "/") { out += "(?:.*/)?"; i += 2; } else { out += ".*"; i += 1; } } else if (c === "*") out += "[^/]*"; else if (c === "?") out += "[^/]"; else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&"); } return new RegExp(`^${out}$`); };
    let seed = 7; const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n; const word = (parts, max) => Array.from({ length: rnd(max) + 1 }, () => parts[rnd(parts.length)]).join(""); let hits = 0;
    for (let i = 0; i < 20_000; i++) { const glob = word(["a", "b", "/", ".", "*", "**", "**/", "?", "+"], 7); const s = word(["a", "b", "/", ".", "+", "ab"], 8); const want = old(glob).test(s); hits += want; assert.equal(D.globToRegExp(glob).test(s), want, `${glob} on ${s}`); } assert.ok(hits > 500, String(hits));
  });
  test("F-15: an owned path with a wildcard anywhere is the folder in front of it", () => {
    const parsed = doc(["A-1", "server/one.mjs"], ["B-1", "web/app.js"], ["C-1", "server/deep/two.mjs"]); const ids = (...owns) => D.resolveDesignRulesForTask({ parsed, item: { task: "", owns } }).matchedIds;
    for (const o of ["server/**", "server/*", "server/*.mjs", "server/**/*.mjs", "server\\*.mjs", "server/o?e.mjs", "./server/**/x/*.mjs", "C:\\work\\app\\server\\*.mjs"]) assert.deepEqual(ids(o), ["A-1", "C-1"], o);
    assert.deepEqual(ids("server/deep/*.mjs"), ["C-1"]); assert.deepEqual(ids("server/one.mjs"), ["A-1"]); assert.deepEqual(ids("\\\\?\\C:\\work\\server\\one.mjs"), ["A-1"]); assert.deepEqual(ids("*.css"), []); assert.deepEqual(ids("docs/*.md"), []);
  });
  test("F-16: the block without a match keeps its last lines, however many mechanisms there are", () => {
    for (const n of [1, 18, 60, 200, 2000]) for (const taskType of ["fix", "code"]) {
      const parsed = doc(...Array.from({ length: n }, (_, i) => [`R-${i}`, `other/x${i}.mjs`])); const cards = { cards: [1, 2].map((i) => ({ name: `C${i}`, files: ["server/a.mjs"], bullets: Array.from({ length: 6 }, () => "b".repeat(100)) })) };
      for (const c of [undefined, cards]) { const { block } = D.resolveDesignRulesForTask({ parsed, cards: c, item: { taskType, task: "x", owns: ["server/a.mjs"] } }); assert.ok(block.length <= 4000, String(block.length)); assert.match(block, /Name 0/); assert.match(block, /code, read that '## Mechanism:' section first\./); assert.match(block, /run_guards\.mjs` \(must exit 0\)\./); assert.equal(block.endsWith("<why>`."), taskType === "fix"); if (n === 2000) assert.match(block, /and \d+ more/); if (n === 18) assert.match(block, /Name 17/); }
    }
    const long = D.parseDesignRules(`## Mechanism: ${"n".repeat(9000)}\n### A-1: t\n- Applies-To: x.mjs\n- Guard: g:c\n- Rule: r.`); const { block } = D.resolveDesignRulesForTask({ parsed: long, item: { taskType: "fix", task: "", owns: ["y.mjs"] } }); assert.ok(block.length <= 4000 && block.endsWith("<why>`."));
  });
});

// ==== F-17 ====
test("F-17: a release tag is exactly vX.Y.Z", () => {
  const head = "a".repeat(40); const git = (args) => { const k = args.join(" "); if (k.startsWith("rev-parse -q --verify")) throw new Error("no tag"); return k === "rev-parse HEAD" ? head : k.startsWith("rev-parse --abbrev-ref") ? "origin/main" : k.startsWith("rev-list") ? "0" : k.startsWith("worktree") ? "worktree /repo\nHEAD x\n" : ""; };
  const check = (tag, v = "1.2.0") => gitPreflight({ tag, git, versions: { "package.json": v } }); assert.deepEqual(check("v1.2.0").errors, []); assert.deepEqual(check("v1.2.0-beta.1", "1.2.0-beta.1").errors, []);
  for (const tag of ["1.2.0", "V1.2.0", "v1.2.0 ", " v1.2.0", "v1.2.0\n", "vv1.2.0", "v1.2", "v1.2.0;x", "", null, undefined, ["v1.2.0"]]) assert.match(check(tag).errors.join(), /is not vX\.Y\.Z/, JSON.stringify(tag)); assert.match(check("v1.2.1").errors.join(), /does not match package\.json/);
});
