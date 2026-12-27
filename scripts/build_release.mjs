#!/usr/bin/env node
// v1.0.0 (WRK-39): the one way to build the Windows release. Usage:
//   node scripts/build_release.mjs              build, move the setup to dist/, sign it, scan everything for personal paths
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
import { hashFileSha256Sync } from "../server/update_signing.mjs";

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

function repoFiles() {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error("git ls-files failed");
  return r.stdout.split("\0").filter(Boolean).map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f));
}

function scan() {
  const files = [EXE, SETUP, ...repoFiles()];
  let bad = 0;
  for (const f of files) for (const why of personalLeaks(fs.readFileSync(f))) { bad++; console.error(`LEAK ${path.relative(ROOT, f)}: ${why}`); }
  console.log(`privacy scan: ${files.length} files (the program, the setup, all sources), ${bad} leaks`);
  if (bad) throw new Error("personal paths found: do not publish this build");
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
