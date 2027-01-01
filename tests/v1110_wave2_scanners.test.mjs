// v1.1.10 Wave 2, lane 2B: text scanners that no long line, blank line or missing space can slow down (B-04, B-18, B-26, B-62), and the two
// wrong answers of the method checks (B-24 indexed pictures, B-57 "*(out) = call()").
// Speed is judged by growth: the same work on 4 times the text, each in a child process with a hard stop. Never by a fixed time.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { extractPaths } from "../server/design_rules.mjs";
import { decodePng } from "../server/image_metrics.mjs";
import { LIMIT_KEY, auditObligations, inspectImage, runDetectors } from "../server/method_checks.mjs";
import { parseQueenOutput } from "../server/orchestrator.mjs";
import { listedPictures, queenPictureNote } from "../server/queen_pictures.mjs";
import { neutralizeControlMarkers } from "../server/wave_planner.mjs";
import { tempDir } from "./temp_dirs.mjs";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server");

/** Child: run `body(input)` at n and 4n (best of 3 each) and print both times. `input` is built by `make(n)`. */
function growth(module, body, make, n) {
  const code = `const M = await import(${JSON.stringify(pathToFileURL(path.join(SERVER, module)).href)}); const make = ${make}; const run = ${body};
    const time = (k) => { const x = make(k); let best = Infinity; for (let i = 0; i < 3; i++) { const t = performance.now(); run(M, x); best = Math.min(best, performance.now() - t); } return best; };
    time(${n}); console.log(JSON.stringify([time(${n}), time(${4 * n})])); process.exit(0);`;
  const r = spawnSync(process.execPath, ["--max-old-space-size=700", "--input-type=module", "-e", code], { encoding: "utf8", timeout: 20_000, windowsHide: true });
  assert.equal(r.error, undefined, `stopped by the hard limit: ${r.error?.message}`); assert.equal(r.status, 0, r.stderr.slice(-600));
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
}
const SHAPES = {
  japanese: "(n) => \"これは長い日本語の文章です。\".repeat(n / 14)", base64: "(n) => \"QUJDRA9x\".repeat(n / 8)", blankLines: "(n) => \"Done.\" + \"\\n\".repeat(n) + \"x\"", crlfLines: "(n) => \"Done.\" + \"\\r\\n\".repeat(n / 2) + \"x\"",
  dashes: "(n) => \"-\".repeat(n)", dots: "(n) => \"a.\".repeat(n / 2)", slashes: "(n) => \"a/\".repeat(n / 2)", spaces: "(n) => \"REPLY_TO_USER\" + \" \".repeat(n) + \"x\"", endings: "(n) => \"a.png\".repeat(n / 5) + \"x\"",
};
const SCANNERS = [["queen_pictures.mjs", "(M, x) => M.queenPictureNote(x)", "B-04 queenPictureNote"], ["design_rules.mjs", "(M, x) => M.extractPaths(x)", "B-62 extractPaths"], ["orchestrator.mjs", "(M, x) => M.parseQueenOutput(x)", "B-26 parseQueenOutput"], ["wave_planner.mjs", "(M, x) => M.neutralizeControlMarkers(x)", "B-26 neutralizeControlMarkers"], ["chat_import.mjs", "(M, x) => M.isRoyalSwarmInternalPrompt(x)", "B-26 sibling: imported chats"]];

describe("speed grows with the length of the text, not with its square", () => {
  for (const [module, body, name] of SCANNERS) test(`${name}: every shape of long text`, { concurrency: false }, () => {
    const make = `(n) => [${Object.values(SHAPES).join(", ")}].map((f) => f(n))`;
    const [small, big] = growth(module, `(M, list) => { const f = ${body}; for (const x of list) f(M, x); }`, make, 15_000);
    // linear is 4 times, quadratic 16. Below 40 ms the clock and the garbage collector are louder than the scan.
    assert.ok(big < 40 || big / small < 9, `${Math.round(small)} ms -> ${Math.round(big)} ms`);
  });
  // v1.2.0: the scanners of v1.1.11. Each gets the long texts above and the shapes its own patterns start on.
  const OWN = {
    keys: "(n) => \"-----BEGIN PRIVATE KEY-----\\n\".repeat(n / 28)", pairs: "(n) => \"password: \".repeat(n / 10)", assigned: "(n) => \"api_key = \\\"\".repeat(n / 11)", tokens: "(n) => \"sk-\" + \"a1\".repeat(n / 2)", jwt: "(n) => \"eyJ\" + \"a.\".repeat(n / 2)",
    braces: "(n) => \"{\".repeat(n)", findings: "(n) => \"{\\\"findings\\\":[\".repeat(n / 13)", fences: "(n) => \"```\\n\".repeat(n / 4)", quotes: "(n) => \"\\\"\".repeat(n)", diff: "(n) => \"diff --git a/x b/x\\n@@\\n+a\\n\".repeat(n / 25)", diffHead: "(n) => \"diff --git a/\" + \"\\\" b/\".repeat(n / 4)",
    marks: "(n) => \"a<!--b-->c```\".repeat(n / 13)", nestedMarks: "(n) => \"<!\".repeat(n / 4) + \"--\".repeat(n / 4)", hiddenSigns: "(n) => \"a\\u200b\".repeat(n / 2)", splitKeys: "(n) => \"Token-->AKIA-->Z9Q2M7B4T8W3Y6D1-->js \".repeat(n / 36)", manyStarts: "(n) => \"AKIA-->\".repeat(n / 7)",
    orders: "(n) => \"stop all the bees and \".repeat(n / 22)", start: "(n) => \"please start \".repeat(n / 13)", commas: "(n) => \"wind down, \".repeat(n / 11)", folders: "(n) => \"C:/a b/\".repeat(n / 7)", failed: "(n) => \"error exited with \".repeat(n / 18)",
  };
  const NEWER = [
    ["secret_patterns.mjs", "(M, x) => { M.secretText(x); M.secretText(x, { code: true }); M.maskKeyBlocks(x); }", "secretText and maskKeyBlocks"],
    ["stuck_loop.mjs", "(M, x) => { M.normalizeFailure(x); M.failureSignature({ check: \"c\", text: x }); M.failureTail({ stdout: x, stderr: x, output: x }); }", "failure signatures"],
    ["chat_protocol.mjs", "(M, x) => { M.detectChatStartIntent(x); M.detectProtocolChange(x); M.detectStopOrder(x); }", "orders in the chat"],
    ["blind_review.mjs", "(M, x) => { M.readDiff(x); M.withoutSecrets(x); M.parseBlindReply(x, { shown: x, directive: x }); }", "blind review"],
    ["visual_critic.mjs", "(M, x) => M.parseFindings(x, [{ id: \"o\", level: \"must\" }], [\"a.png\"])", "parseFindings"],
    ["design_rules.mjs", "(M, x) => { M.parseBuilderCards(x); M.parseDesignRules(x); M.noNewGuardReason(x); }", "rules and cards"],
    ["rotation_recap.mjs", "(M, x) => M.cleanHandoff(x)", "cleanHandoff (DAT-23)"], ["project_memory.mjs", "(M, x) => M.cleanFact(x)", "cleanFact (DAT-23)"],
    ["secret_cleaner.mjs", "(M, x) => { const scrub = (s) => s.replaceAll(\"c```a\", \"[redacted]\"); M.cleanUntilStable(x, { scrub, marks: [\"<!--\", \"-->\", \"```\"] }); }", "cleanUntilStable (DAT-23)"],
    ["worker_return.mjs", "(M, x) => { const r = M.parseWorkerReturn(x); M.returnLines({ ...r, files: [x.slice(0, 2000)] }); M.parseWorkerReturn(`BLOCKED: ${x}`); }", "the return of a bee (DAT-23)"],
  ];
  for (const [module, body, name] of NEWER) test(`v1.1.11 ${name}: every shape of long text`, { concurrency: false }, () => {
    const make = `(n) => [${[...Object.values(SHAPES), ...Object.values(OWN)].join(", ")}].map((f) => f(n))`;
    const [small, big] = growth(module, `(M, list) => { const f = ${body}; for (const x of list) f(M, x); }`, make, 15_000);
    assert.ok(big < 40 || big / small < 9, `${Math.round(small)} ms -> ${Math.round(big)} ms`);
  });
  test("B-18: a script in one long line: assignments, nested calls, calls that never close", () => {
    const dir = tempDir("rsds-w2scan-");
    const make = `(n) => { const fs = process.getBuiltinModule("fs"); const lines = ["a.textContent=b,".repeat(n / 16), "fillText(".repeat(n / 9), "x.text=(a.innerText=[".repeat(n / 21), "drawText(a.text='q',b);".repeat(n / 23), "fillText(\\n".repeat(n / 10)]; lines.forEach((l, i) => fs.writeFileSync(${JSON.stringify(dir)} + "/v" + n + "_" + i + ".js", l)); return lines.map((_, i) => "v" + n + "_" + i + ".js"); }`;
    const body = `(M, files) => M.runDetectors({ contract: { rules: [{ id: "R", detector: { id: "placeholder_wording_scan", globs: ["**/*.js"], tier: "block" } }] }, root: ${JSON.stringify(dir)}, files })`;
    const [small, big] = growth("method_checks.mjs", body, make, 64_000);
    assert.ok(big < 40 || big / small < 9, `${Math.round(small)} ms -> ${Math.round(big)} ms`);
  });
});

describe("the scanners still find what they found", () => {
  test("B-04: pictures named in a prompt", () => {
    assert.deepEqual(listedPictures("see shots/a.png, (C:\\shots\\b.JPG) and `web/c d.webp` x.pngx y.png- z.jpeg, w.png."), ["shots/a.png", "C:\\shots\\b.JPG", "d.webp", "z.jpeg"]);
    assert.deepEqual(listedPictures("画像はこちら:画面/一.png をどうぞ .png"), ["画像はこちら:画面/一.png"]);
    assert.deepEqual(listedPictures(null), []);
    const many = Array.from({ length: 11 }, (_, i) => `shots/p${i}.png`).join("\n");
    assert.match(queenPictureNote(many), /This turn names 11 pictures\. Open at most 8/); assert.equal(queenPictureNote("a.png b.png"), "");
    const deep = `${"folder_name/".repeat(300)}end.png`; assert.deepEqual(listedPictures(`x ${deep} y`), [deep]); // a long valid path stays whole
  });
  test("B-62: paths named in a task", () => {
    assert.deepEqual(extractPaths("Fix server/index.mjs, web\\app.js (and C:\\work\\my-app\\src\\main.rs). See https://example.com/a/b.js and package.json; also ./docs/*.md"), ["server/index.mjs", "web\\app.js", "C:\\work\\my-app\\src\\main.rs", "package.json", "./docs/*.md"]);
    assert.deepEqual(extractPaths("x/y style.css a//b ../up/one.ts foo.bar.json C:/x"), ["x/y", "style.css", "/b", "../up/one.ts", "bar.json", "C:/x"]);
    const deep = `src/${"nested-folder/".repeat(60)}file.js`; assert.deepEqual(extractPaths(`edit ${deep} now`), [deep]);
  });
  test("B-26: every form of a section head is still read", () => {
    for (const eol of ["\n", "\r\n"]) for (const [head, plan] of [["REPLY_TO_USER:", "DISPATCH_PLAN:"], ["**REPLY_TO_USER**", "  ## **DISPATCH_PLAN**:"], ["# REPLY_TO_USER", "  **DISPATCH_PLAN** :"], ["REPLY_TO_USER : hello", "DISPATCH_PLAN"], ["\u00a0REPLY_TO_USER:", "DISPATCH_PLAN:"]]) {
      const p = parseQueenOutput([head, head.includes("hello") ? "" : "hello", "", "", plan, "", "```json", "[{\"task\":\"count files\",\"taskType\":\"code\"}]", "```"].join(eol));
      assert.equal(p.reply, "hello", `${head} / ${plan}`); assert.equal(p.dispatch.length, 1, `${head} / ${plan}`);
    }
    assert.equal(neutralizeControlMarkers("a\n\n  ## DISPATCH_PLAN: x"), "a\n\n  ## [worker-text] DISPATCH_PLAN: x");
  });
});

const scan = (dir, name, text, detector) => { fs.writeFileSync(path.join(dir, name), text); return runDetectors({ contract: { rules: [{ id: "R", detector: { globs: ["**/*"], tier: "block", ...detector } }] }, root: dir, files: [name] }); };
describe("B-18: what is shown on the screen is still read, and a cut check is never called clean", () => {
  const WORDS = { id: "placeholder_wording_scan" };
  test("the same words count as before", () => {
    const dir = tempDir("rsds-w2scan-");
    for (const [name, text, line] of [["a.js", "x.textContent = \"FOOD\";", 1], ["b.js", "ctx.fillText(\n  \"FOOD\", 1, 2);", 2], ["c.js", "a.text = b, c.text = \"FOOD\"", 1], ["d.gd", "label.text = \"A\" + \\\n  \"FOOD\"", 2], ["e.js", "a.text = pick(\"x\", \"FOOD\");", 1], ["f.js", "draw(ctx.fillText(up(\"FOOD\"), 1))", 1], ["g.js", "ctx.fillText(a.text = \"q\", 1); b.text = \"FOOD\"", 1]]) {
      const r = scan(dir, name, text, WORDS); assert.deepEqual([r.blocks.length, r.blocks[0]?.line], [1, line], name);
    }
    for (const [name, text] of [["h.js", "const kinds = [\"FOOD\"]; a.text = kinds[0];"], ["i.js", "a.text = names[\"FOOD\"];"], ["j.js", "a.text = \"x\", list = [\"FOOD\"];"], ["k.js", "if (a.text == \"FOOD\") go();"]]) assert.equal(scan(dir, name, text, WORDS).hits.length, 0, name);
  });
  test("a script past the limit is named as not completely checked", () => {
    const dir = tempDir("rsds-w2scan-"); const text = `${"fillText(".repeat(20)}${" ".repeat(150_000)}\n`.repeat(70); // calls that never close, on 70 long lines
    const r = scan(dir, "huge.js", text, WORDS);
    assert.equal(r.truncated, true); const hit = r.hits.find((h) => h.key === LIMIT_KEY); assert.equal(hit?.file, "huge.js"); assert.equal(hit.tier, "flag");
  });
});

describe("B-57: a line that starts with a pointer is code", () => {
  const BAN = { id: "literal_token_in_globs", literals: ["DrawDebugBox"] };
  test("calls behind a dereference are found, comments are not", () => {
    const dir = tempDir("rsds-w2scan-");
    for (const [name, line] of [["a.cpp", "  *(out) = DrawDebugBox(w);"], ["b.c", "  **slot = DrawDebugBox(w);"], ["c.h", "\t*p = DrawDebugBox(w);"]]) assert.equal(scan(dir, name, `void f(){\n${line}\n}\n`, BAN).blocks.length, 1, name);
    for (const [name, text] of [["d.cpp", "/*\n * DrawDebugBox is old\n *(DrawDebugBox) too\n */\nint a;"], ["e.cpp", "// DrawDebugBox\nint a;"], ["f.cpp", "/** DrawDebugBox\n ** DrawDebugBox\n **/\nint a;"]]) assert.equal(scan(dir, name, text, BAN).hits.length, 0, name);
  });
});

const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length); b.write(type, 4, "latin1"); data.copy(b, 8); b.writeUInt32BE(zlib.crc32(b.subarray(4, 8 + data.length)) >>> 0, 8 + data.length); return b; };
/** pixel(x, y) -> the sample (type 0 and 3) or [gray, alpha] (type 4). */
function png({ size, type, bits = 8, palette = null, clear = null, pixel }) {
  const head = Buffer.alloc(13); head.writeUInt32BE(size); head.writeUInt32BE(size, 4); head[8] = bits; head[9] = type;
  const per = type === 4 ? 2 : 1; const stride = Math.ceil((size * per * bits) / 8); const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { const v = pixel(x, y); const at = y * (stride + 1) + 1; if (type === 4) { raw[at + x * 2] = v[0]; raw[at + x * 2 + 1] = v[1]; } else raw[at + ((x * bits) >> 3)] |= v << (8 - bits - ((x * bits) & 7)); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), ...(palette ? [chunk("PLTE", Buffer.from(palette))] : []), ...(clear ? [chunk("tRNS", Buffer.from(clear))] : []), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
const COLOURS = [0, 0, 0, 220, 40, 40, 40, 200, 40];
const board = (x, y) => (x > 50 && x < 200 && y > 50 && y < 200 ? (((x >> 5) + (y >> 5)) % 2) + 1 : 0);
describe("B-24: real indexed and grayscale art is no stand-in", () => {
  const audit = (buf) => { const root = tempDir("rsds-w2art-"); fs.writeFileSync(path.join(root, "board.png"), buf); fs.writeFileSync(path.join(root, "main.gd"), "var t = load(\"res://board.png\")\n"); return auditObligations({ root, contract: { obligations: [{ id: "art", pillarId: "p", state: "final", files: ["board.png"] }] } })[0]; };
  test("art passes at every depth, one flat colour does not", () => {
    for (const bits of [2, 4, 8]) assert.equal(audit(png({ size: 1024, type: 3, bits, palette: COLOURS, pixel: board })).state, "final", `indexed, ${bits} bits`);
    for (const bits of [1, 2, 4, 8]) assert.equal(audit(png({ size: 256, type: 0, bits, pixel: (x, y) => (board(x, y) ? 1 : 0) * ((1 << bits) - 1) })).state, "final", `gray, ${bits} bits`);
    assert.equal(audit(png({ size: 256, type: 4, pixel: (x, y) => [90, board(x, y) ? 255 : 0] })).state, "final", "one colour on a clear ground is an icon");
    for (const flat of [{ type: 3, palette: COLOURS, pixel: () => 1 }, { type: 0, pixel: () => 120 }, { type: 4, pixel: () => [120, 255] }]) { const r = audit(png({ size: 256, ...flat })); assert.equal(r.state, "placeholder", JSON.stringify(flat)); assert.match(r.reason, /one flat colour/); }
  });
  test("the exact colours come out, and a guess alone refuses nothing", () => {
    const img = decodePng(png({ size: 32, type: 3, bits: 2, palette: COLOURS, clear: [0], pixel: (x) => x % 3 }), { expand: true });
    assert.deepEqual([...img.data.subarray(0, 12)], [0, 0, 0, 0, 220, 40, 40, 255, 40, 200, 40, 255]);
    assert.throws(() => decodePng(png({ size: 32, type: 3, palette: COLOURS, pixel: () => 1 })), /color type 3/); // every other caller keeps its strict reader
    assert.throws(() => decodePng(png({ size: 32, type: 3, palette: COLOURS, pixel: () => 9 }), { expand: true }), /not in the palette/);
    const wide = png({ size: 1024, type: 3, palette: COLOURS, pixel: () => 0 }); wide[24] = 16; // a kind nobody can read: 16 bits, its checksum is off
    const guess = inspectImage(wide); assert.deepEqual([guess.problem, guess.sure], ["flat", false]); assert.equal(audit(wide).state, "final");
    assert.equal(audit(Buffer.from("no picture at all")).state, "placeholder");
  });
});
