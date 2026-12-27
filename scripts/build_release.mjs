#!/usr/bin/env node
// v1.0.0 (WRK-39): the one way to build the Windows release. Usage:
//   node scripts/build_release.mjs              build, move the setup to dist/, sign it, scan everything (see fileLeaks())
//   node scripts/build_release.mjs --no-sign    the same without a signature (a PC without the release key)
//   node scripts/build_release.mjs --scan-only  only the scan of what is already built
//
// Rust writes the full path of every source file into the program (panic messages), which would publish the account name of
// whoever builds it. --remap-path-prefix replaces those folders. A Cargo config file cannot read the environment, so the
// folders are looked up here, on the PC that builds, and none of them is ever written into the repository.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SECRET_TEXT } from "../server/uncommitted_files.mjs";
import { hashFileSha256Sync } from "../server/update_signing.mjs";
import { SAFE_USER_NAMES } from "../tests/guards/data_safety.guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAURI_CLI = "@tauri-apps/cli@2.13.0"; // the version src-tauri/nsis/installer.nsi was made for, and the one of the preview workflow: another one may not pack
const RELEASE = path.join(ROOT, "src-tauri", "target", "release");
const EXE = path.join(RELEASE, "royal-swarm-desktop-studio.exe");
const NSIS_OUT = path.join(RELEASE, "bundle", "nsis");
const SETUP = path.join(ROOT, "dist", "Royal-Swarm Desktop Studio Setup.exe");

/** Compiler flags that take this PC's folders out of the program. The last match wins, so the wide ones come first. */
export function remapFlags({ home = os.homedir(), root = ROOT, env = process.env } = {}) {
  const pairs = [[home, "home"], [env.CARGO_HOME || path.join(home, ".cargo"), "cargo"], [env.RUSTUP_HOME || path.join(home, ".rustup"), "rustup"], [root, "rsds"]];
  return pairs.map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
}

/** The environment for Cargo: flags the caller already set stay in front. */
export function releaseEnv(env = process.env, opts = {}) {
  const own = env.CARGO_ENCODED_RUSTFLAGS ? env.CARGO_ENCODED_RUSTFLAGS.split("\x1f") : String(env.RUSTFLAGS || "").split(/\s+/).filter(Boolean);
  return { ...env, CARGO_ENCODED_RUSTFLAGS: [...own, ...remapFlags({ env, ...opts })].join("\x1f") };
}

/** What must never be in a published file: this account's folders and the build folder, with any kind of slash. */
export function personalPatterns({ home = os.homedir(), root = ROOT } = {}) {
  const esc = (p) => p.split(/[\\/]+/).filter(Boolean).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]+");
  return [["home folder", home], ["build folder", root]].map(([why, p]) => ({ why, re: new RegExp(esc(p), "i") }));
}

/** The reasons `buf` may not be published ([] = clean). Finds UTF-8 and UTF-16 text. */
export function personalLeaks(buf, patterns = personalPatterns()) {
  const text = buf.toString("latin1");
  const wide = text.replace(/\0/g, "");
  return patterns.filter(({ re }) => re.test(text) || re.test(wide)).map(({ why }) => why);
}

const FREE_MAIL = /^(?:(?:gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|rocketmail|icloud|aol|gmx|proton|protonmail|fastmail|zoho|yandex)\.[a-z.]{2,8}|(?:me|mac|mail)\.com|pm\.me|web\.de)$/;
const SAFE_MAIL_DOMAIN = /^(?:users\.noreply\.github\.com|example\.(?:com|net|org)|(?:.+\.)?(?:localhost|example|invalid|test))$/;
/** Public addresses that belong in the sources: the ones of services, the credit a license asks for, and a sample in a Rust test. */
const SAFE_MAIL = new Set(["git@github.com", "noreply@github.com", "noreply@anthropic.com", "biljir@pobox.com", "a@b.com"]);
const USER_FOLDER = /[a-z]:[\\/]+Users[\\/]+(?![([])([^\\/:*?"<>|\s$%{}`'\0]+)/gi;
const isTestFile = (rel) => /^tests[\\/]/.test(rel);
const isBinary = (rel) => /\.(?:exe|dll|node|bin|png|webp|jpe?g|gif|ico|woff2?|ttf)$/i.test(rel);

/** The same bytes read as plain text and as UTF-16, from an even and from an odd place. */
function readings(buf) {
  const plain = buf.toString("latin1");
  if (!plain.includes("\0")) return [plain];
  // whole pairs in a copy of their own: Node 24 crashes without a word on an odd number of bytes from an odd address
  const wide = (from) => Buffer.from(buf.subarray(from, from + ((buf.length - from) & ~1))).toString("utf16le");
  return [plain, wide(0), wide(1)];
}

/** Every mail address in `text`, in small letters. Looks only around each "@": one pattern over a 20 MB program takes minutes. */
function* mails(text) {
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    const name = /[\w.%+-]+$/.exec(text.slice(Math.max(0, at - 64), at))?.[0];
    const domain = name && /^(?:[a-z0-9-]{1,63}\.){0,8}[a-z0-9-]{2,63}/i.exec(text.slice(at + 1, at + 256))?.[0];
    if (domain) yield [`${name}@${domain}`.toLowerCase(), domain.toLowerCase()];
  }
}

function realMail(rel, text, own) {
  for (const [mail, domain] of mails(text)) {
    if (FREE_MAIL.test(domain) || own.includes(mail)) return true; // never fine, in no file
    if (isTestFile(rel) || isBinary(rel)) continue; // made-up addresses of the tests; other people's libraries, and packed bytes that only look like one
    if (SAFE_MAIL.has(mail) || SAFE_MAIL_DOMAIN.test(domain) || !/\.[a-z]{2,}$/.test(domain) || /^\dx\.\w+$/.test(domain)) continue; // name@2x.png is a picture
    return true;
  }
  return false;
}

/** Everything that may not be published in `buf`, the content of `rel` ([] = clean): folders, mail addresses, keys. */
export function fileLeaks(rel, buf, { home = os.homedir(), root = ROOT, user = os.userInfo().username, emails = [] } = {}) {
  const out = personalLeaks(buf, personalPatterns({ home, root }));
  const texts = readings(buf);
  const own = emails.map((m) => m.toLowerCase()).filter((m) => m && !SAFE_MAIL_DOMAIN.test(m.split("@")[1] || ""));
  const safe = (name) => SAFE_USER_NAMES.includes(name.toLowerCase());
  const account = user && !safe(user) ? new RegExp(`[\\\\/](?:Users|home)[\\\\/]+${user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i") : null;
  if (texts.some((t) => account?.test(t) || [...t.matchAll(USER_FOLDER)].some((m) => !safe(m[1])))) out.push("a user folder");
  if (texts.some((t) => realMail(rel, t, own))) out.push("a mail address");
  if (!isTestFile(rel) && texts.some((t) => SECRET_TEXT.some((re) => re.test(t)))) out.push("a key or token"); // the redaction tests are full of made-up keys
  return out;
}

/** Commits whose author or committer shows a real address. rows = [hash, author, mail, committer, mail]. */
export function commitLeaks(rows) {
  const hidden = (mail) => /@users\.noreply\.github\.com$/i.test(mail) || mail === "noreply@github.com";
  return rows.filter(([, an, ae, cn, ce]) => !hidden(ae) || !hidden(ce) || /\S@\S/.test(an + cn)).map(([hash]) => `commit ${hash.slice(0, 7)}: the author or committer shows a real mail address`);
}

function git(...args) {
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

function commits() {
  const text = git("log", "--format=%H%x00%an%x00%ae%x00%cn%x00%ce");
  if (!text) throw new Error("git log failed");
  return text.trim().split("\n").map((l) => l.trim().split("\0"));
}

function repoFiles() {
  const list = git("ls-files", "-z", "--cached", "--others", "--exclude-standard");
  if (list === null) throw new Error("git ls-files failed");
  return list.split("\0").filter(Boolean).map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f));
}

function scan() {
  const files = [EXE, SETUP, ...repoFiles()];
  const emails = [git("config", "user.email")?.trim()].filter(Boolean);
  const log = commits();
  const found = commitLeaks(log);
  for (const f of files) { const rel = path.relative(ROOT, f); for (const why of fileLeaks(rel, fs.readFileSync(f), { emails })) found.push(`${rel}: ${why}`); }
  for (const line of found) console.error(`LEAK ${line}`);
  const bad = found.length;
  console.log(`privacy scan: ${files.length} files (the program, the setup, all sources) and ${log.length} commits, ${bad} leaks`);
  if (bad) throw new Error("personal data found: do not publish this build");
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", windowsHide: true, timeout: 40 * 60_000, ...opts });
  if (r.status !== 0) throw new Error(`${path.basename(cmd)} ${args[0]} failed (${r.error?.message || `exit ${r.status}`})`);
}

function main() {
  const args = process.argv.slice(2);
  const wrong = args.find((a) => !["--no-sign", "--scan-only"].includes(a));
  if (wrong) throw new Error(`unknown argument: ${wrong}`);
  if (args.includes("--scan-only")) return scan();
  if (process.platform !== "win32") throw new Error("the setup can only be built on Windows");
  const setups = () => (fs.existsSync(NSIS_OUT) ? fs.readdirSync(NSIS_OUT).filter((n) => n.endsWith(".exe")) : []);
  for (const n of setups()) fs.rmSync(path.join(NSIS_OUT, n)); // only the setup of this run may end up in dist/
  const npx = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
  run(process.execPath, [npx, "--yes", "--prefer-offline", TAURI_CLI, "build"], { env: releaseEnv() }); // its beforeBuildCommand runs the guards
  const built = setups();
  if (built.length !== 1) throw new Error(`expected one setup in ${path.relative(ROOT, NSIS_OUT)}, found ${built.length}`);
  fs.mkdirSync(path.dirname(SETUP), { recursive: true });
  fs.rmSync(`${SETUP}.sig`, { force: true }); // it belongs to the setup that is replaced now
  fs.renameSync(path.join(NSIS_OUT, built[0]), SETUP);
  if (!args.includes("--no-sign")) {
    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    const signer = path.join(ROOT, "scripts", "sign_release.mjs");
    run(process.execPath, [signer, SETUP, "--version", version]);
    run(process.execPath, [signer, "--verify", SETUP, "--version", version]);
  }
  scan();
  console.log(`setup: ${path.relative(ROOT, SETUP)}, ${fs.statSync(SETUP).size} bytes, sha256 ${hashFileSha256Sync(SETUP)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); } catch (e) { console.error(`Error: ${e?.message || e}`); process.exit(1); }
}
