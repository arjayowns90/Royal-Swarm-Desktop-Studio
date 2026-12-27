// Picture upscaling with Real-ESRGAN on this PC (v2.16.0, docs/DESIGN_RULES.md MED-07).
//  - Royal-Swarm does not ship the program or its model files, and never fetches them by itself. install() needs the user's own
//    click AND the id of the licence note that was on the screen; without both it only answers with that note.
//  - The download is one fixed release file, checked by size and SHA-256 before anything is unpacked. Only the files named
//    below are unpacked, each under its own fixed name.
//  - A picture is made with the GPU lease held by the caller (server/media_studio.mjs), arguments only, never a shell.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { insideWithoutLinks, isUncPath } from "./local_open.mjs";
import { treeKiller } from "./runners.mjs";
import { spawnHidden } from "./subprocess.mjs";
import { safeModelUrl } from "./voice_models.mjs";

export const UPSCALER_DIR = "upscaler";
export const UPSCALER_EXE = "realesrgan-ncnn-vulkan.exe";
/** x2 and x4 use the model that was trained for that size; each needs its two files in the "models" folder. */
export const UPSCALE_MODELS = Object.freeze({
  2: Object.freeze({ model: "realesr-animevideov3", stem: "realesr-animevideov3-x2", label: "x2, fast, best for drawn pictures" }),
  4: Object.freeze({ model: "realesrgan-x4plus", stem: "realesrgan-x4plus", label: "x4, slower, best for photos" }),
});
const modelFiles = (scale) => ["bin", "param"].map((x) => `models/${UPSCALE_MODELS[scale].stem}.${x}`);
export const UPSCALER_PACK = Object.freeze({
  id: "realesrgan-ncnn-vulkan-20220424",
  url: "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip",
  page: "https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0",
  bytes: 45_474_481, sha256: "abc02804e17982a3be33675e4d471e91ea374e65b70167abc09e31acb412802d",
  files: Object.freeze([UPSCALER_EXE, "vcomp140.dll", ...modelFiles(2), ...modelFiles(4)]),
  licence: "Real-ESRGAN is made by Xintao Wang, not by Royal-Swarm. Its code is under the BSD 3-Clause licence and the program that runs it under the MIT licence. Royal-Swarm found no separate licence for the model files, so check the project page before you sell pictures made with them.",
});
export const UPSCALE_SETUP = "Upscaling needs the free Real-ESRGAN program, and it is not on this PC yet. Download it here, or choose the program file if you already have it.";
export const UPSCALE_LIMITS = Object.freeze({ runMs: 10 * 60_000, downloadMs: 20 * 60_000, outPixels: 70_000_000, minSide: 16 });
const ERR_KEEP = 8000;
const err = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/** { width, height } from the header of a PNG, JPEG or WebP picture, or null. */
export function pictureSize(b) {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let p = 2; p + 9 < b.length;) {
      if (b[p] !== 0xff) return null; const m = b[p + 1]; if (m === 0xff) { p++; continue; }
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { height: b.readUInt16BE(p + 5), width: b.readUInt16BE(p + 7) };
      p += 2 + Math.max(2, b.readUInt16BE(p + 2));
    }
    return null;
  }
  if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === "VP8L") { const v = b.readUInt32LE(21); return { width: 1 + (v & 0x3fff), height: 1 + ((v >>> 14) & 0x3fff) }; }
    if (kind === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/** The named files of a ZIP archive, as a Map. A name that is not in `names` is never looked at, so no path can come from the file. */
export function unzipNamed(buf, names, maxBytes = 200 * 1024 * 1024) {
  const bad = () => err(502, "the downloaded file is damaged", "bad_archive"); const out = new Map(); let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw bad();
  try {
    let at = buf.readUInt32LE(end + 16);
    for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
      if (buf.readUInt32LE(at) !== 0x02014b50) throw bad();
      const method = buf.readUInt16LE(at + 10); const packed = buf.readUInt32LE(at + 20); const size = buf.readUInt32LE(at + 24); const nameLen = buf.readUInt16LE(at + 28); const local = buf.readUInt32LE(at + 42); const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
      if (names.includes(name)) {
        if (size > maxBytes || ![0, 8].includes(method) || buf.readUInt32LE(local) !== 0x04034b50) throw bad();
        const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28); const data = buf.subarray(from, from + packed);
        const file = method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, size) }) : Buffer.from(data); if (file.length !== size) throw bad();
        out.set(name, file);
      }
      at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    }
  } catch { throw bad(); }
  if (names.some((x) => !out.has(x))) throw bad();
  return out;
}

export const buildUpscaleArgs = ({ file, out, scale, modelsDir }) => ["-i", file, "-o", out, "-n", UPSCALE_MODELS[scale].model, "-s", String(scale), "-m", modelsDir, "-f", "png"];

export function createUpscaler({ dataDir, getSavedPath = () => null, setSavedPath = () => {}, fetchImpl = null, spawnImpl = null, killTree = null, pack = UPSCALER_PACK, onChange = () => {}, limits = {}, platform = process.platform }) {
  const LIMITS = { ...UPSCALE_LIMITS, ...limits }; const home = path.join(dataDir, UPSCALER_DIR);
  let loading = null; // { ac, got, done }
  let problem = ""; let lastEmit = 0;
  const underTests = () => Boolean(process.env.NODE_TEST_CONTEXT);
  const program = () => { const saved = getSavedPath(); const p = saved || path.join(home, UPSCALER_EXE); return isFile(p) ? p : null; };
  const scalesOf = (exe) => (exe ? Object.keys(UPSCALE_MODELS).map(Number).filter((s) => modelFiles(s).every((f) => isFile(path.join(path.dirname(exe), f)))) : []);

  /** Looks at files only. Safe to ask at any time: it never downloads and never starts anything. */
  function status() {
    const exe = program(); const scales = scalesOf(exe); const custom = Boolean(getSavedPath());
    return { ready: scales.length > 0, scales: scales.map((s) => ({ scale: s, label: UPSCALE_MODELS[s].label })), custom, downloading: Boolean(loading), progress: loading ? Math.min(1, loading.got / pack.bytes) : null, problem: exe && !scales.length ? "The program is there, but its model files are missing. They belong in a folder named models next to it." : custom && !exe ? "The chosen program file is gone. Choose it again, or download it here." : problem,
      setup: UPSCALE_SETUP, licence: { id: pack.id, text: pack.licence, page: pack.page }, bytes: pack.bytes, canDownload: platform === "win32" };
  }
  async function fetchPack(job) {
    if (!fetchImpl && underTests()) throw err(409, "the upscaler is never downloaded in tests", "no_download"); const get = fetchImpl || ((...a) => globalThis.fetch(...a)); const signal = AbortSignal.any([job.ac.signal, AbortSignal.timeout(LIMITS.downloadMs)]);
    let url = safeModelUrl(pack.url); let res;
    for (let hop = 0; ; hop++) {
      if (!url || hop > 5) throw err(502, "the download led to an unknown address, so it was ended", "bad_redirect");
      res = await get(url, { redirect: "manual", signal }); if (![301, 302, 303, 307, 308].includes(res.status)) break;
      url = safeModelUrl(res.headers.get("location"), url); try { await res.body?.cancel?.(); } catch { /* already closed */ }
    }
    if (!res.ok || !res.body) throw err(502, `the download was refused (HTTP ${res.status})`, "refused");
    const parts = [];
    for await (const c of res.body) { job.got += c.length; if (job.got > pack.bytes) throw err(502, "the download is not the expected file, so it was thrown away", "bad_hash"); parts.push(Buffer.from(c)); if (Date.now() - lastEmit > 500) { lastEmit = Date.now(); onChange(); } }
    const buf = Buffer.concat(parts);
    if (buf.length !== pack.bytes || crypto.createHash("sha256").update(buf).digest("hex") !== pack.sha256) throw err(502, "the download is not the expected file, so it was thrown away", "bad_hash");
    return buf;
  }
  const drop = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a leftover folder harms nothing */ } };
  /** The files land in a new folder first; the real one appears only when all of them are there. */
  function place(buf) {
    const files = unzipNamed(buf, pack.files); const mark = crypto.randomBytes(4).toString("hex"); const tmp = `${home}.new-${mark}`; const old = `${home}.old-${mark}`; let moved = false; if (!insideWithoutLinks(dataDir, home)) throw err(409, "the upscaler folder leads to another place on this PC; Royal-Swarm does not use it", "linked_folder");
    try {
      for (const [name, data] of files) { const p = path.join(tmp, ...name.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data, { flag: "wx" }); }
      if (fs.existsSync(home)) { fs.renameSync(home, old); moved = true; } // the working copy goes only after the new one stands
      fs.renameSync(tmp, home);
    } catch (e) { try { if (moved && !fs.existsSync(home)) fs.renameSync(old, home); } catch { /* the old copy stays next to it, whole */ } drop(tmp); throw e?.status ? e : err(500, "the upscaler could not be saved on this PC", "not_saved"); }
    if (moved) drop(old); // only ever a folder this function made itself
  }
  /** The user's click on Download, made while the licence note was on the screen. Answers at once; the rest is live progress. */
  function install({ confirmed = false, licence = "" } = {}) {
    if (confirmed !== true || licence !== pack.id) throw err(409, `Read this first. ${pack.licence}`, "licence", { details: { licence: { id: pack.id, text: pack.licence, page: pack.page }, bytes: pack.bytes } });
    if (platform !== "win32") throw err(409, "this download is for Windows only; choose a program file instead", "platform");
    if (loading) throw err(409, "the download is already running", "busy");
    const job = { ac: new AbortController(), got: 0, done: null }; loading = job; problem = "";
    job.done = fetchPack(job).then((buf) => { if (job.ac.signal.aborted) throw err(499, "stopped", "stopped"); place(buf); setSavedPath(null); }).catch((e) => { problem = job.ac.signal.aborted ? "The download was stopped." : e?.status ? `${e.message[0].toUpperCase()}${e.message.slice(1)}.` : "The download did not work. Check your internet connection and try again."; }).finally(() => { loading = null; onChange(); });
    onChange(); return status();
  }
  function choose(raw) {
    const p = String(raw ?? "").trim(); if (!p) { setSavedPath(null); problem = ""; onChange(); return status(); }
    if (!path.isAbsolute(p) || isUncPath(p) || isUncPath(path.resolve(p)) || !/^realesrgan-ncnn-vulkan(?:\.exe)?$/i.test(path.basename(p)) || !isFile(p)) throw err(400, `pick the file ${UPSCALER_EXE} on this PC (no network folders)`, "bad_path");
    if (!scalesOf(p).length) throw err(400, "the model files are missing: they belong in a folder named models next to the program", "no_models");
    setSavedPath(p); problem = ""; onChange(); return status();
  }
  /** What the picture will be, or why not. Asked before the GPU is taken. */
  function plan({ file, scale }) {
    const s = Number(scale); if (!Object.hasOwn(UPSCALE_MODELS, String(s))) throw err(400, "choose x2 or x4", "bad_scale");
    const exe = program(); const scales = scalesOf(exe); if (!scales.length) throw err(409, UPSCALE_SETUP, "upscaler_missing"); if (!scales.includes(s)) throw err(409, `the model files for x${s} are missing`, "no_models");
    const size = pictureSize(fs.readFileSync(file)); if (!size || size.width < LIMITS.minSide || size.height < LIMITS.minSide) throw err(415, "the size of this picture could not be read", "unreadable");
    const width = size.width * s; const height = size.height * s; if (width * height > LIMITS.outPixels) throw err(413, `this picture is too large for x${s}: the result would be ${width} x ${height}`, "too_large");
    return { exe, scale: s, width, height };
  }
  /** One picture. The caller holds the GPU lease and gives it back only after this has ended. */
  function run({ exe, scale, width, height }, { file, out, signal = null, onProgress = () => {} }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(err(499, "stopped", "stopped")); if (!spawnImpl && underTests()) return reject(err(409, "the upscaler never starts in tests", "no_start"));
      let child; try { child = spawnHidden(exe, buildUpscaleArgs({ file, out, scale, modelsDir: path.join(path.dirname(exe), "models") }), { cwd: path.dirname(exe), stdio: ["ignore", "pipe", "pipe"], reapTree: true, ...(spawnImpl ? { spawnImpl } : {}) }); } catch { return reject(err(502, "the upscaler could not be started", "failed")); }
      const kill = treeKiller(child, killTree ? { killTree } : spawnImpl ? { killTree: async () => { child.kill?.(); } } : {}); let text = ""; let why = null; let over = false;
      const stop = (code) => { if (why || over) return; why = code; void kill(); }; const onAbort = () => stop("stopped"); const limit = setTimeout(() => stop("timeout"), LIMITS.runMs); signal?.addEventListener("abort", onAbort, { once: true });
      const hear = (c) => { text = (text + String(c)).slice(-ERR_KEEP); const p = [...String(c).matchAll(/(\d{1,3}(?:[.,]\d+)?)%/g)].at(-1); if (p) onProgress(Math.min(1, Number(p[1].replace(",", ".")) / 100)); };
      child.stdout?.on("data", hear); child.stderr?.on("data", hear);
      const end = (code) => {
        if (over) return; over = true; clearTimeout(limit); signal?.removeEventListener("abort", onAbort); const fail = (e) => { try { fs.rmSync(out, { force: true }); } catch { /* still open somewhere: the staging folder loses old files after 24 hours */ } reject(e); };
        if (why === "stopped") return fail(err(499, "stopped", "stopped")); if (why === "timeout") return fail(err(502, "the upscaler took too long and was ended", "timeout"));
        if (/vkCreateInstance|invalid gpu|no vulkan|vkAllocateMemory|vkCreateDevice/i.test(text) && (code !== 0 || !isFile(out))) return fail(err(502, "the upscaler could not use this graphics card. Update its driver, or close other programs that use it", "gpu")); if (code !== 0) return fail(err(502, "the upscaler ended with an error", "failed"));
        let got = null; try { got = pictureSize(fs.readFileSync(out)); } catch { /* no file */ } if (got?.width !== width || got?.height !== height) return fail(err(502, "the upscaler saved no usable picture", "empty"));
        return resolve({ file: out, width, height });
      };
      // An error of a program that did start is no end: it still holds the video memory until it is closed.
      child.on("error", () => { if (!child.pid) end(null); }); child.on("close", (code) => end(code)); return undefined;
    });
  }
  return { status, install, choose, plan, run, cancelDownload() { if (!loading) return false; loading.ac.abort(); return true; }, async stopAll() { const l = loading; if (!l) return; l.ac.abort(); await l.done; } };
}
