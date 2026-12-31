// v1.2.1 QA fixes, wave 2: a program whose whole name is its extension, five ways a secret got through the live stream, short tags on
// saved keys, and temporary files that a failed save left behind.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { migrateStateJsonToSqlite } from "../server/db_migrate.mjs";
import { createKeyStore, createStreamScrubber, scrubWorkerText } from "../server/keystore.mjs";
import { BLOCKED_EXTENSIONS, effectiveExtension, imageTypeFor, isBlockedExtension, isBlockedTarget } from "../server/local_open.mjs";
import { maskKeyBlocks } from "../server/secret_patterns.mjs";
import { readMachineLocal, writeMachineLocal } from "../server/voice_models.mjs";
import { tempDir } from "./temp_dirs.mjs";

// ==== F-01 ====
test("a file whose whole name is a program extension is blocked like any other program", () => {
  for (const ext of BLOCKED_EXTENSIONS) for (const n of [`C:\\x\\${ext}`, `C:/x/${ext.toUpperCase()}`, `${ext}. .`]) if (process.platform === "win32" || !n.includes("\\")) assert.equal(isBlockedExtension(n), true, n);
  for (const n of [".gitignore", ".env", ".png", ".batch", "bat", "x/.bat/notes.txt", ".", "", null]) assert.equal(isBlockedExtension(n), false, String(n));
  const file = path.join(tempDir("rsds-v121-dot-"), ".bat"); fs.writeFileSync(file, "@rem nothing\r\n"); assert.equal(isBlockedTarget(file), true);
  assert.equal(effectiveExtension(".png"), "", "pictures are recognised as before"); assert.equal(imageTypeFor("x/.png"), null);
});

// ==== F-02 to F-06 ====
describe("the live stream hides what the whole text hides", () => {
  const A = "AbCdEfGhIjKlMnOpQrStUvWxYz0123"; const STORED = "MyStoredKey-Value_9981-zzTop!x7Q"; const PW = "S3cretPassw0rdXyZ"; const BODY = "QffsRq2LjMz9l5O/LAvoMjrz/vSRNJUz74notHqMabcdABCD0123456789+/xyzW";
  /** null = something that is no text comes in between. */
  function stream(steps, secrets = [], opts = {}) { const s = createStreamScrubber((t) => scrubWorkerText(t, secrets), { secrets: () => secrets, ...opts }); return steps.map((x) => (x === null ? s.softFlush() : s.push(x))).join("") + s.flush(); }
  const whole = (steps, secrets) => scrubWorkerText(steps.join(""), secrets); // join() writes nothing for null
  const same = (steps, needle, secrets) => { const w = whole(steps, secrets); assert.ok(!w.includes(needle), "the whole text hides it"); assert.equal(stream(steps, secrets), w, JSON.stringify(steps)); };
  /** Cut at every place, with and without a stop there, and letter by letter. */
  const everywhere = (text, needle, secrets) => { for (let i = 1; i < text.length; i++) { const [a, b] = [text.slice(0, i), text.slice(i)]; same([a, b], needle, secrets); same([a, null, b], needle, secrets); } same([...text], needle, secrets); };

  test("F-02: a stored key with a sign that ends a word", () => {
    same([`key is ${STORED}`, " ok\n"], "MyStored", [STORED]); same([`key is ${STORED.slice(0, 29)}`, `${STORED.slice(29)} ok\n`], "MyStored", [STORED]);
    everywhere(`key is ${STORED} and ${STORED}abc, ok\n`, "MyStored", [STORED]); everywhere(`"${"a!b".repeat(5)}"`, "a!ba!b", ["a!b".repeat(5)]);
  });
  test("F-02: also at the end of a very long run, and nothing is kept for ever", () => {
    for (const n of [7000, 8170, 8192, 9000]) for (const tail of [1, 30, 32, 500, 512]) { const text = `${"x".repeat(n)}${STORED}${"y".repeat(tail)}`; for (const cut of [n + 5, n + 31]) assert.ok(!stream([text.slice(0, cut), text.slice(cut)], [STORED]).includes("MyStored"), `${n} ${tail} ${cut}`); }
    const s = createStreamScrubber((t) => t, { secrets: () => [STORED] }); for (let i = 0; i < 50; i++) s.push(STORED.slice(0, 29).repeat(20)); assert.ok(s.pending <= 8192 + STORED.length, String(s.pending));
  });
  test("F-03: the name of a secret parameter in a link, cut anywhere", () => {
    for (const name of ["key", "api_key", "apikey", "access_token", "token"]) { same([`GET https://api.x.dev/v1?a=1&${name.slice(0, -2)}`, null, `${name.slice(-2)}=${A}&x=1 done\n`], A); everywhere(`GET https://api.x.dev/v1?${name}=${A}&x=1 done\n`, A); }
    const s = createStreamScrubber((t) => t); assert.equal(s.push("What do you want?") + s.softFlush(), "What do you want?", "a question is not held back");
  });
  test("F-04: an address right behind a colour code or a written line end", () => {
    same(["\u001b[32mpostgres:", null, `//admin:${PW}@db.internal:5432/app\u001b[0m\n`], PW); same(['{"out":"x\\nhttps:/', null, `/admin:${PW}@host/repo.git"}`], PW);
    everywhere(`\u001b[32mpostgres://admin:${PW}@db.internal:5432/app\u001b[0m\n`, PW); everywhere(`{"out":"\\npostgres://admin:${PW}@db/app"}`, PW);
  });
  test("F-05: the first line of a private key in pieces", () => {
    const json = `{"out":"cat key\\n-----BEGIN PRIVATE KEY-----\\n${BODY}\\n-----END PRIVATE KEY-----\\n"}`; const at = json.indexOf("BEG");
    same([json.slice(0, at), null, "BEG", null, json.slice(at + 3)], BODY); same([json.slice(0, at), null, "B", null, json.slice(at + 1)], BODY);
    const shell = `\u001b[33m-----BEGIN OPENSSH PRIVATE KEY-----\n${BODY}\n-----END OPENSSH PRIVATE KEY-----\nbye\n`; everywhere(json, BODY); everywhere(shell, BODY); everywhere(`BEGIN PRIVATE KEY-----\n${BODY}\n-----END PRIVATE KEY-----\n`, BODY);
    for (const text of [json, shell]) { const s = [...text].flatMap((c) => [c, null]); assert.ok(!stream(s).includes(BODY.slice(0, 12)), "a stop after every letter"); }
    const calm = (t) => { const s = createStreamScrubber((x) => x); return s.push(t) + s.softFlush(); }; for (const t of ["well-", "the DB", "10 GB", "MAYBE"]) assert.equal(calm(t), t, "an ordinary word is not cut in two");
  });
  test("F-06: a listing with line numbers of a key that has a head", () => {
    const key = (head) => ["-----BEGIN RSA PRIVATE KEY-----", ...head, "", BODY, [...BODY].reverse().join(""), "-----END RSA PRIVATE KEY-----", "after the key"];
    for (const head of [["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,ABCDEF0123456789ABCDEF0123456789"], ["Version: GnuPG v2", "Comment: mine"]]) for (const f of [(l, i) => `     ${i + 1}\t${l}`, (l, i) => `${i + 1}\u2192${l}`, (l, i) => `    ${i + 1}\u2192${l}`, (l, i) => `${i + 1}: ${l}`, (l, i) => `${i + 1} | ${l}`, (l) => l]) {
      const text = key(head).map(f).join("\n"); const out = scrubWorkerText(text); assert.ok(!out.includes(BODY.slice(0, 12)) && !/ENCRYPTED|GnuPG/.test(out), out); assert.match(out, /after the key$/);
      for (const cut of [40, 60, 90, 130]) assert.equal(stream([text.slice(0, cut), null, text.slice(cut)]), out);
    }
    const talk = "-----BEGIN PRIVATE KEY-----\n1\u2192 is how it starts\n2\u2192 and more words"; assert.match(maskKeyBlocks(talk), /is how it starts/, "words behind a mere mention stay");
  });
  test("the cleaning stays fast on long input", () => {
    for (const text of ["?".repeat(100_000), "&a".repeat(50_000), `${" 1".repeat(50_000)}`, `-----BEGIN PRIVATE KEY-----\n${"1\u2192".repeat(20_000)}`, "/x".repeat(50_000) + "?", "B".repeat(100_000)]) { const t0 = performance.now(); stream([text, null, "x"], [STORED]); assert.ok(performance.now() - t0 < 1500, `${text.slice(0, 20)}: ${performance.now() - t0} ms`); }
  });
});

// ==== F-07 ====
test("a saved key opens only with its whole 16-byte tag", async () => {
  const dir = tempDir("rsds-v121-tag-"); const file = path.join(dir, "secrets.bin"); const value = "sk-test-0123456789-abcdef"; const open = () => createKeyStore({ dataDir: dir, protector: "aes" });
  await open().setKey("openaiApiKey", value); assert.equal(await open().getKey("openaiApiKey"), value); const good = fs.readFileSync(file, "utf8"); const tag = Buffer.from(JSON.parse(good).entries.openaiApiKey.tag, "base64"); assert.equal(tag.length, 16);
  for (const n of [15, 12, 8, 4]) {
    const j = JSON.parse(good); j.entries.openaiApiKey.tag = tag.subarray(0, n).toString("base64"); fs.writeFileSync(file, JSON.stringify(j));
    let got = null; try { got = await open().getKey("openaiApiKey"); } catch { /* refused */ } assert.notEqual(got, value, `${n} bytes`);
  }
  fs.writeFileSync(file, good); assert.equal(await open().getKey("openaiApiKey"), value);
});

// ==== F-08 ====
describe("a save that fails leaves no temporary file behind", () => {
  /** Every way of writing to a file that is open fails as on a full disk. */
  function fullDisk(t) {
    const kept = { fsyncSync: fs.fsyncSync }; const full = () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); }; fs.fsyncSync = full; const back = () => Object.assign(fs, kept); t.after(back); return back;
  }
  test("machine_local.json", (t) => {
    const dir = tempDir("rsds-v121-ml-"); writeMachineLocal(dir, { modelsDir: "C:\\models" }); const back = fullDisk(t);
    for (let i = 0; i < 3; i++) assert.throws(() => writeMachineLocal(dir, { modelsDir: "C:\\other" }), (e) => e.status === 409 && !/ENOSPC|machine_local|tmp/.test(e.message)); back();
    assert.deepEqual(fs.readdirSync(dir), ["machine_local.json"]); assert.equal(readMachineLocal(dir).modelsDir, "C:\\models");
    writeMachineLocal(dir, { modelsDir: "C:\\other" }); assert.equal(readMachineLocal(dir).modelsDir, "C:\\other"); assert.deepEqual(fs.readdirSync(dir), ["machine_local.json"]);
  });
  test("v2_migrated.marker", (t) => {
    const dir = tempDir("rsds-v121-mark-"); const back = fullDisk(t); assert.throws(() => migrateStateJsonToSqlite(dir)); back();
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes("marker")), []); migrateStateJsonToSqlite(dir); assert.ok(fs.existsSync(path.join(dir, "v2_migrated.marker")));
  });
});
