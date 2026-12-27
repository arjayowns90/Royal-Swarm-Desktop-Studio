// v1.1.1: bees of other CLIs are not told about skills that only Antigravity can load (PLG-03), and the tests and docs of
// a change do not make it a hard task.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { extensionsSummary } from "../server/extensions.mjs";
import { difficultyOf } from "../server/router.mjs";

const sk = (source, slug, extra = {}) => ({ id: `${source}:${slug}`, slug, name: slug, source, enabled: true, path: null, description: "", ...extra });
const slugs = (skills, opts) => extensionsSummary({ skills }, opts).filter((l) => l.startsWith("- /")).map((l) => l.slice(3).split(" ")[0]);

describe("skills of Antigravity plugins", () => {
  const skills = [...Array.from({ length: 45 }, (_, i) => sk("antigravity-plugin", `ap-${i}`)), sk("antigravity-plugin", "shared"), sk("codex", "shared"), sk("codex", "cx"), sk("antigravity", "mine"), sk("project-agents", "proj")];
  test("no other CLI hears about them, and they take no place in the list", () => {
    assert.deepEqual(slugs(skills, { cli: "claude" }), ["proj", "mine", "shared", "cx"], "a plugin skill of the same name does not hide the one that works");
    assert.deepEqual(slugs(skills, { cli: "codex" }), ["mine"]);
    assert.deepEqual(slugs(skills, { cli: "qwen" }), ["proj", "mine", "shared", "cx"]);
    assert.match(extensionsSummary({ skills }, { cli: "claude" })[0], /^Enabled skills \(4;/);
    assert.match(extensionsSummary({ skills }, { cli: "claude" }).join("\n"), /\/shared \[codex\]/);
  });
  test("the Queen still sees all of them, and an Antigravity bee loads them by itself", () => {
    assert.match(extensionsSummary({ skills }, { cli: null })[0], /^Enabled skills \(49;/);
    assert.deepEqual(slugs(skills, { cli: "agy" }), ["proj", "cx"], "unchanged");
  });
});

describe("files that make a task hard", () => {
  const tier = (owns, extra = {}) => difficultyOf({ taskType: "code", owns, ...extra }).tier;
  test("four files of the program do, its tests and docs do not", () => {
    assert.equal(tier(["server/a.mjs", "server/b.mjs", "web/c.js", "web/d.css"]), "deep");
    assert.equal(tier(["server/a.mjs", "tests/a.test.mjs", "tests/guards/a.guard.mjs", "docs/DESIGN_RULES.md", "README.md"]), "standard");
    assert.equal(tier(["server/a.mjs", "web/b.js", "web/c.js", "src/d.spec.ts", "src/e.test.tsx", "tests", "docs/"]), "standard");
    assert.equal(tier(["server/a.mjs", "server/b.mjs", "web/c.js", "web/latest/d.js", "tests/x.test.mjs"]), "deep", "a name that only contains 'test' is a normal file");
    assert.match(difficultyOf({ taskType: "code", owns: ["a.js", "b.js", "c.js", "d.js", "tests/e.test.js"] }).why, /^touches 4 files or folders$/);
  });
  test("one file under several spellings counts once", () => {
    assert.equal(tier(["server/a.mjs", "server\\a.mjs", "./server/a.mjs", "Server/A.mjs", "server//a.mjs"]), "standard");
    assert.equal(tier([]), "standard"); assert.equal(tier(undefined), "standard");
  });
  test("a Studio task is counted the same way", () => {
    assert.equal(difficultyOf({ taskType: "code", studio: { files: ["a.js", "tests/a.test.js", "tests/b.test.js", "docs/a.md"] } }).tier, "standard");
    assert.equal(difficultyOf({ taskType: "code", studio: { files: ["a.js", "b.js", "c.js", "d.js"] } }).tier, "deep");
  });
});
