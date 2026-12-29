// v1.1.10 Wave 2, lane 2H: keys in worker output (#4), text with stray zero bytes (B-21), private folders (B-22, B-41) and cuts that never
// split a character (B-40, M2). Every secret here is made up and put together from pieces.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createBrowserStore } from "../server/browser_store.mjs";
import { chosenFiles } from "../server/council_evidence.mjs";
import { createHandoffNoteBoard } from "../server/handoff_notes.mjs";
import { createStreamScrubber, scrubWorkerText } from "../server/keystore.mjs";
import { readNotesForHandoff } from "../server/notes_relay.mjs";
import { cleanSharedItem } from "../server/peer_collab.mjs";
import { buildKlingRequest } from "../server/provider_kling.mjs";
import { parseLine } from "../server/royal_sky_dsl.mjs";
import { createScheduler } from "../server/scheduler.mjs";
import { createKeyBlockFilter, KEY_SHAPES_ALL, secretText } from "../server/secret_patterns.mjs";
import { clipReport, createReportFiles, withoutPaths } from "../server/studio_reports.mjs";
import { cleanSteps } from "../server/step_checklist.mjs";
import { listUncommitted, textEncoding } from "../server/uncommitted_files.mjs";
import { closeAll, makeRepo } from "./v2120_studio_rig.mjs";
import { tempDir } from "./temp_dirs.mjs";

after(closeAll);
const j = (...p) => p.join("");
const BODY = Array.from({ length: 6 }, (_, i) => `${j("MIIE", "vQIBADANBgkqhkiG9w0BAQEF")}${i}${"aB3+/xYz".repeat(4)}`); const PEM = (kind = "RSA ", nl = "\n") => [j("-----BEGIN ", kind, "PRIVATE KEY-----"), ...BODY, "Zm9v==", j("-----END ", kind, "PRIVATE KEY-----")].join(nl);
const PW = j("hunter", "2024x"); const HOST = "db.example.invalid";
const KEYS = { aws: j("AKIA", "Q7WERTYU2OPASDFG"), "aws session": j("ASIA", "Q7WERTYU2OPASDFG"), stripe: j("sk_", "live_", "9aB8cD7eF6gH5iJ4kL"), "stripe restricted": j("rk_", "live_", "9aB8cD7eF6gH5iJ4kL"), jwt: j("eyJ", "hbGciOiJIUzI1NiJ9", ".eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0", ".dozjgNryP4J3jVmNHl0w5N_XgL0n3I9"), openai: j("sk-", "or-v1-Ab3dEf6hIj9kLm2nOp5q") };
const VALUE = { address: [j("https://admin:", PW, "!,;x@", HOST, "/a"), `${PW}!,;x`], "npm line": [j("//registry.npmjs.org/:_auth", "Token=", "Abcdefgh-ijkl;mnop"), "Abcdefgh-ijkl;mnop"], "npm auth": [j("_auth = ", "dXNlcjpwYXNz1Q=="), "dXNlcjpwYXNz1Q=="] };

describe("#4: keys in worker output", () => {
  test("each kind goes, and the words around it stay", () => {
    for (const [k, v] of Object.entries(KEYS)) { assert.equal(secretText(v), true, `${k}: Git saving refuses it`); assert.equal(scrubWorkerText(`the key ${v} is set\n${v}`), "the key [redacted] is set\n[redacted]", k); assert.equal(scrubWorkerText(`x="${v}";`), 'x="[redacted]";', k); }
    assert.equal(scrubWorkerText(`fetch ${VALUE.address[0]} now`), `fetch https://admin:[redacted]@${HOST}/a now`); assert.equal(scrubWorkerText(VALUE["npm line"][0]), j("//registry.npmjs.org/:_auth", "Token=[redacted]")); assert.equal(scrubWorkerText(VALUE["npm auth"][0]), "_auth = [redacted]");
  });
  test("a private key goes as a whole, however it is written", () => {
    for (const kind of ["", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "]) assert.equal(scrubWorkerText(`a\n${PEM(kind)}\nb`), "a\n[redacted]\nb"); assert.equal(scrubWorkerText(`a\r\n${PEM("", "\r\n")}\r\nb`), "a\r\n[redacted]\r\nb");
    assert.equal(scrubWorkerText(JSON.stringify({ k: PEM(), n: 1 })), '{"k":"[redacted]","n":1}'); assert.equal(scrubWorkerText(`K="${PEM("", " ")}" x`), 'K="[redacted]" x'); assert.equal(scrubWorkerText(`${PEM()}\nmid\n${PEM("EC ")}`), "[redacted]\nmid\n[redacted]");
    const pgp = [j("-----BEGIN PGP PRIVATE", " KEY BLOCK-----"), "Version: X 1", "", ...BODY, "=abCD", j("-----END PGP PRIVATE", " KEY BLOCK-----")].join("\n"); assert.equal(scrubWorkerText(`${pgp}\nb`), "[redacted]\nb");
    const lines = PEM().split("\n"); for (const [name, text] of [["cat -n", lines.map((l, i) => `     ${i + 1}\t${l}`)], ["a difference", lines.map((l) => `+${l}`)], ["code", lines.map((l) => `  "${l}\\n" +`)]]) for (const cut of [lines.length, 4]) { const out = scrubWorkerText(`${text.slice(0, cut).join("\n")}\nplain words stay here`); assert.equal(BODY.some((b) => out.includes(b.slice(0, 20))), false, `${name} ${cut}: ${out}`); assert.match(out, /plain words stay here$/, `${name} ${cut}`); }
  });
  test("a key without an end goes as far as it reaches; a mere mention hides nothing", () => {
    const cut = PEM().slice(0, 250); assert.equal(scrubWorkerText(`a\n${cut}`), "a\n[redacted]"); assert.equal(scrubWorkerText(`${cut}\nThen the command failed, sadly.`), "[redacted]\nThen the command failed, sadly."); assert.equal(scrubWorkerText(`{"k":"${JSON.stringify(cut).slice(1, -1)}", "n": 1}`).includes("MIIE"), false);
    assert.equal(scrubWorkerText(j("A file with -----BEGIN PRIVATE", " KEY----- in it, so I left it alone.\nNext line.")), "A file with [redacted] in it, so I left it alone.\nNext line.");
    const pub = PEM().replaceAll("PRIVATE", "PUBLIC"); assert.equal(scrubWorkerText(pub), pub);
  });
  test("prose, code and a YAML password (a known limit) stay as they are", () => {
    for (const t of ["password: hunter2 is weak", "db:\n  password: value123456", "self._auth = HTTPBasicAuth(user, pw)", "this._auth=createAuthClient(options)", "_auth = default_handler", "_authToken=${NPM_TOKEN}", "see https://example.com:8080/a@b and http://localhost:3000/x", "https://user:short@host", "sk-learn-is-a-library-for-python", "risk-Assessment-2026-of-the-team", "AKIA is a prefix", "eyJ is how it starts", "BEGIN the work -----", "a ----- b", "SELECT * FROM t; -- BEGIN"]) assert.equal(scrubWorkerText(t), t);
  });
  test("no state is left between two calls", () => { for (const [re] of KEY_SHAPES_ALL) assert.equal(re.lastIndex, 0); for (let i = 0; i < 3; i++) assert.equal(scrubWorkerText(KEYS.aws), "[redacted]"); });

  const all = { ...Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, [v, v]])), ...VALUE, "private key": [PEM(), BODY[2]], "private key in JSON": [JSON.stringify(PEM()), BODY[0]] };
  const stream = (parts, soft) => { const s = createStreamScrubber(scrubWorkerText); let out = ""; for (const p of parts) { out += s.push(p); if (soft) out += s.softFlush(); } return { live: out, end: out + s.flush() }; };
  for (const [k, [text, secret]] of Object.entries(all)) test(`live text, cut at every place: ${k}`, () => {
    const whole = `before ${text} after it\nend`; const want = scrubWorkerText(whole); assert.equal(want.includes(secret), false);
    for (const soft of [false, true]) { for (let i = 1; i < whole.length; i++) assert.equal(stream([whole.slice(0, i), whole.slice(i)], soft).end, want, `${soft} ${i}: ${JSON.stringify(whole.slice(Math.max(0, i - 12), i))}`); }
    for (const n of [1, 2, 3, 7, 50]) assert.equal(stream(whole.match(new RegExp(`[\\s\\S]{1,${n}}`, "g")), false).end, want, `pieces of ${n}`);
  });
  test("a run that is stopped in the middle of a key shows none of it, and a huge one is not kept", () => {
    const whole = `x ${PEM()}`; for (let i = 60; i < whole.length; i += 3) { const { live, end } = stream([whole.slice(0, 20), whole.slice(20, i)], true); for (const t of [live, end]) assert.equal(/MIIE|aB3\+/.test(t), false, t); }
    const f = createKeyBlockFilter(); let out = f.push(j("-----BEGIN PRIVATE", " KEY-----\n")); let most = 0; for (let i = 0; i < 3000; i++) { out += f.push(i % 7 ? "Ab3+".repeat(100) : `${"Ab3+".repeat(20)}\n`); most = Math.max(most, f.size); } assert.ok(most < 10_000, `${most} kept`); out += f.push(j("\n-----END PRIVATE", " KEY-----\ndone")) + f.end(); assert.equal(out, "[redacted]\ndone");
  });
  test("ordinary live text is not held back", () => { const s = createStreamScrubber(scrubWorkerText); assert.equal(s.push("The work is done, "), "The work is done, "); assert.equal(s.push("all well") + s.softFlush(), "all well"); assert.equal(s.push("- one\n- two\n---\n"), "- one\n- two\n---\n"); assert.equal(s.push("well-") + s.softFlush(), "well-"); });
  test("a saved Studio report and its folder hold none of them", () => {
    const dir = tempDir("rsds-w2h-"); const files = createReportFiles({ dataDir: dir, scrub: scrubWorkerText }); const text = Object.values(all).map(([t]) => t).join("\nand\n"); const file = files.save("job_1", "task_1", text); const saved = fs.readFileSync(file, "utf8"); for (const [k, [, secret]] of Object.entries(all)) assert.equal(saved.includes(secret), false, k);
  });
  test("large odd texts take time that grows with their size, no faster", () => {
    const code = `import { scrubWorkerText } from ${JSON.stringify(new URL("../server/keystore.mjs", import.meta.url).href)};
      const make = { sk: (n) => "sk-a".repeat(n / 4), jwt: (n) => "eyJ-aaaaaaaa".repeat(n / 12), address: (n) => "://a:b1".repeat(n / 7), auth: (n) => "_auth=(".repeat(n / 7), begin: (n) => "BEGIN A ".repeat(n / 8), mention: (n) => "-----BEGIN PRIVATE" + " KEY----- a, ".repeat(1) + "word word ".repeat(n / 10), keys: (n) => ("-----BEGIN PRIVATE" + " KEY-----\\nab c.\\n").repeat(n / 36), spaces: (n) => "_auth" + " ".repeat(n), dashes: (n) => "-".repeat(n) };
      const ms = (f, n) => { const t = f(n); let best = 1e9; for (let i = 0; i < 3; i++) { const a = performance.now(); scrubWorkerText(t); best = Math.min(best, performance.now() - a); } return best; };
      console.log(JSON.stringify(Object.fromEntries(Object.entries(make).map(([k, f]) => [k, [ms(f, 60000), ms(f, 360000)]]))));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 60_000, windowsHide: true }); assert.equal(r.status, 0, r.stderr || "too slow");
    for (const [k, [a, b]] of Object.entries(JSON.parse(r.stdout))) assert.ok(b < 60 || b / Math.max(a, 2) < 15, `${k}: ${a.toFixed(1)} ms, then ${b.toFixed(1)} ms for six times the text`);
  });
});

describe("B-21: text with zero bytes in it", () => {
  const T = `db:\n  note: hello\n  aws: ${KEYS.aws}\n`; const buf = (t, enc = "utf8") => Buffer.from(t, enc); const be = (t) => buf(t, "utf16le").swap16();
  test("which kind of text it is", () => {
    for (const [want, b] of [["utf8", buf("plain")], ["utf8", buf(`${T}\0`)], ["utf8", buf(`a\0${T}`)], ["utf8", buf(`${"line of a log\n".repeat(50)}\0\0\0`)], ["utf16le", buf(T, "utf16le")], ["utf16be", be(T)], ["utf16le", Buffer.concat([Buffer.from([255, 254]), buf("x", "utf16le")])], ["utf16be", Buffer.concat([Buffer.from([254, 255]), be("x")])], [null, Buffer.alloc(64)], [null, Buffer.from([0x89, 0x50, 0, 0, 0, 13, 0, 0, 0, 0, 1, 2, 0, 3, 0, 0])], [null, Buffer.from(Array.from({ length: 900 }, (_, i) => (i * 37) % 256))]]) assert.equal(textEncoding(b), want, JSON.stringify(b.toString("latin1").slice(0, 30)));
  });
  test("Git saving and a council find the key; a picture stays free", async () => {
    const dir = await makeRepo(); const split = T.replace("AKIA", "AK\0IA");
    const files = { "nul-end.txt": buf(`${T}\0`), "nul-start.txt": buf(`\0${T}`), "nul-in.txt": buf(split), "le.txt": buf(T, "utf16le"), "be.txt": be(T), "ok.txt": buf("just words\0\n"), "pic.bin": Buffer.concat([Buffer.from([0x89, 0x50, 0, 0, 0, 13]), Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 7) % 256))]) }; for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), b);
    const l = Object.fromEntries((await listUncommitted(dir)).files.map((f) => [f.path, f.locked])); assert.deepEqual(l, { "be.txt": true, "le.txt": true, "nul-end.txt": true, "nul-in.txt": true, "nul-start.txt": true, "ok.txt": false, "pic.bin": false });
    for (const n of ["nul-end.txt", "nul-in.txt"]) assert.throws(() => chosenFiles(dir, [n]), /password or key/); assert.doesNotThrow(() => chosenFiles(dir, ["ok.txt"]));
  });
});

const U = ["Use", "rs"].join(""); const W = (...p) => ["C:", ...p].join("\\");
describe("B-22 and B-41: private folders", () => {
  const board = (title) => cleanSharedItem({ id: "item-1234", kind: "note", title, body: "x" }).title;
  const titleOf = (t) => { const s = board(t); assert.equal(/Jones|Tom\b/.test(s), false, s); return s; };
  test("what a peer sees holds no part of a path with spaces, and the words after it stay", () => {
    for (const [t, want] of [[`Fix ${W(U, "Tom Jones", "My Game", "main.gd")} and test`, "Fix [path] and test"], [`Fix ${W(U, "Tom Jones", "a.txt")}, then b/c`, "Fix [path], then b/c"], [`Open "${W(U, "Tom Jones")}" now`, 'Open "[path]" now'], [`In ${W(U, "Tom Jones")}`, "In [path]"], [`Fix /c/${U}/Tom Jones/x y/a.txt now`, "Fix [path] now"], [`Fix /${U}/Tom Jones/a.txt now`, "Fix [path] now"], ["Read \\\\\\\\nas\\\\Tom Jones\\\\a.txt now".replaceAll("\\\\", "\\"), "Read [path] now"], [`Copy ${W(U, "Tom Jones", "a.txt")} to ${W(U, "Tom Jones", "b.txt")} today`, "Copy [path] to [path] today"], [W(U, "Tom Jörg Jones", "İ", "a.txt"), "[path]"]]) assert.equal(titleOf(t), want, t);
    for (const t of ["Use a/b and c/d", "either/or is fine", "ratio 3:4 is ok", "https://example.com/a b"]) assert.equal(board(t), t);
    const long = W(U, "a b ".repeat(4000)); const t0 = performance.now(); board(long); assert.ok(performance.now() - t0 < 1000);
  });
  test("an error text keeps its words, with a dotted capital I before the path too", () => {
    const root = ["S:", "Work", "Secret Game"].join("\\"); const I = "İ".repeat(8);
    assert.equal(withoutPaths(`${I} saved ${root}\\notes.txt ok`, root), `${I} saved <project>\\notes.txt ok`); assert.equal(withoutPaths(`${I} ${root.toUpperCase()}\\a, ${root.replaceAll("\\", "/")}/b`, root), `${I} <project>\\a, <project>/b`);
    assert.equal(withoutPaths(`open /s/Work/Secret Game/a.txt failed`, root), "open <project>/a.txt failed"); assert.equal(withoutPaths(`read /c/${U}/Some One/a/x.gd failed`), "read <home>/a/x.gd failed"); assert.equal(withoutPaths(`${I} ${W(U, "Some One", "x.gd")} failed`), `${I} <home>\\x.gd failed`);
    assert.equal(withoutPaths(`at ${path.join(os.homedir(), "x.txt")}`), `at ${path.join("<home>", "x.txt")}`); assert.equal(withoutPaths("$& (a+b) [x]", "$&"), "<project> (a+b) [x]"); assert.equal(withoutPaths("docs/c/Users-guide and a/c/x"), "docs/c/Users-guide and a/c/x");
  });
});

describe("B-40 and M2: a cut never splits a character", () => {
  const E = "\u{1F41D}"; const whole = (s, why) => assert.equal(s, s.toWellFormed(), why); const around = (n) => [n - 2, n - 1, n].map((k) => "a".repeat(k) + E.repeat(40));
  test("reports, both ends", () => { for (let n = 300; n < 340; n++) { const { text } = clipReport(E.repeat(2000), n); whole(text, String(n)); } for (let n = 300; n < 340; n++) whole(clipReport(`a${E.repeat(2000)}b`, n).text, String(n)); });
  test("steps, notes and hand-offs", () => {
    for (const t of around(119)) for (const s of cleanSteps([{ title: t }, { title: "b" }, { title: "c" }])) whole(s.title);
    const h = createHandoffNoteBoard({ maxBodyChars: 2000 }); for (const n of [80, 119, 120, 199, 200, 499, 500, 1999, 2000, 3999, 4000]) for (const t of around(n)) { const r = h.post({ fromWorkerId: "w1", topic: t, body: t }); assert.equal(r.ok, true); whole(r.note.topic); whole(r.note.body); }
    const dir = tempDir("rsds-w2h-n-"); const big = "a".repeat(64 * 1024 - 1) + E.repeat(10); for (const p of [["notes.md"], [".royalswarm", "notes.md"], [".hivemind", "notes.md"]]) { fs.mkdirSync(path.dirname(path.join(dir, ...p)), { recursive: true }); fs.writeFileSync(path.join(dir, ...p), big); } const n = readNotesForHandoff(dir); assert.match(n, /truncated/); whole(n);
  });
  test("Royal-Sky's answers, a Kling prompt and a bookmark, also after a restart", () => {
    for (const t of around(500)) for (const verb of ["done", "ask"]) { const a = parseLine(`${verb} ${t}`); whole(a.summary ?? a.question); assert.ok((a.summary ?? a.question).length <= 500); }
    for (const prompt of around(2500)) { const r = buildKlingRequest({ prompt, model: "kling-4.0", resolution: "720p", aspect: "16:9", durationSec: 5 }); whole(r.prompt); assert.equal(r.body.prompt, r.prompt, "the card shows what is sent"); assert.equal(r.shortened, true); assert.ok(r.prompt.length >= 2499 && r.prompt.length <= 2500); }
    const dir = tempDir("rsds-w2h-b-"); const b = createBrowserStore({ dataDir: dir, debounceMs: 0 }); for (const [i, title] of around(200).entries()) b.addBookmark({ url: `https://example.com/${i}`, title, folder: around(120)[i] }); b.flush?.();
    const raw = fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, String(f))).filter((f) => f.endsWith(".json")).map((f) => fs.readFileSync(f, "utf8")).join(""); assert.match(raw, /example\.com\/2/); assert.equal(/\\ud83d(?!\\udc1d)/i.test(raw), false); whole(raw);
  });
  test("a scheduled task, its title and its prompt, on disk too", () => {
    const dir = tempDir("rsds-w2h-s-"); const store = { state: { threads: [], projects: [] }, getProject: () => null }; const open = () => createScheduler({ store, dataDir: dir, orchestrator: {} }); const s = open();
    for (const [i, title] of around(120).entries()) s.create({ title, prompt: around(8000)[i], schedule: { kind: "interval", everyMinutes: 5 } });
    for (const t of open().list()) { whole(t.title); whole(t.prompt); assert.ok(t.title.length >= 119 && t.title.length <= 120); assert.ok(t.prompt.length >= 7999 && t.prompt.length <= 8000); }
  });
});
