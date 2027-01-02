// v2.15.0 (MNU-14): measures a page in a hidden test browser at 100% zoom, 130% zoom and in a narrow window, and fails when a
// visible control, text or panel edge is cut off by more than 1 px. The geometry is server/clip_check.mjs.
// Usage: node scripts/clip_check.mjs <page.html | http://127.0.0.1:port/ | --demo> [--shots <folder>] [--json]
// Exit 0 = nothing is cut off, 1 = something is, 2 = it could not be measured.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CLIP_VIEWS, clipReport, clipText, cssSize, measureExpression } from "../server/clip_check.mjs";
import { findBrowser, rmDirRetry, stopBrowser } from "./boot_probe.mjs";

// Never a word through the speakers from a scripted run (server/voice.mjs silentTts()).
process.env.ROYALSWARM_SILENT_TTS ??= "1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} took longer than ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(t)); };

/**
 * One hidden browser for the whole call, one page after the other, always closed again.
 * fn(page): page.open(url), page.view(view), page.measure(), page.shot() -> Buffer, page.evaluate(js).
 */
export async function withTestPage(fn, { browserPath = findBrowser(), timeoutMs = 60_000 } = {}) {
  if (!browserPath) throw new Error("No Chrome or Edge was found (set CHROME_PATH)");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-clip-"));
  const browser = spawn(browserPath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--mute-audio", "--hide-scrollbars", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let ws = null;
  try {
    return await within((async () => {
      const url = await new Promise((resolve, reject) => {
        let buf = "";
        browser.stderr.on("data", (c) => { buf += c; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) resolve(m[1]); });
        browser.once("error", reject);
        browser.once("exit", (code) => reject(new Error(`the browser ended (${code})`)));
      });
      ws = new WebSocket(url);
      await new Promise((r, no) => { ws.onopen = r; ws.onerror = () => no(new Error("the browser did not answer")); });
      let id = 0; let session = null; let closed = false; const waiting = new Map();
      ws.onmessage = (m) => { const d = JSON.parse(m.data); const p = waiting.get(d.id); if (!p) return; waiting.delete(d.id); if (d.error) p.no(new Error(d.error.message)); else p.ok(d.result); };
      ws.onclose = () => { closed = true; for (const p of waiting.values()) p.no(new Error("the browser closed")); waiting.clear(); };
      const send = (method, params = {}) => (closed || ws.readyState !== WebSocket.OPEN ? Promise.reject(new Error("the browser closed")) : new Promise((ok, no) => { waiting.set(++id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) })); }));
      const { targetId } = await send("Target.createTarget", { url: "about:blank" });
      session = (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
      await send("Page.enable"); await send("Runtime.enable");
      const evaluate = async (expression) => {
        const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      };
      const settle = () => evaluate("(async () => { if (document.fonts) await document.fonts.ready; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return true; })()");
      const page = {
        evaluate, settle,
        async view(v) { const s = cssSize(v); await send("Emulation.setDeviceMetricsOverride", { ...s, deviceScaleFactor: v.zoom, mobile: false }); await settle(); },
        async open(to) {
          const nav = await send("Page.navigate", { url: to });
          if (nav.errorText) throw new Error(`the page did not open: ${nav.errorText}`);
          while (!closed && ws.readyState === WebSocket.OPEN && !(await evaluate("document.readyState === 'complete' && location.href !== 'about:blank'").catch(() => false))) await sleep(50);
          if (closed || ws.readyState !== WebSocket.OPEN) throw new Error("the browser closed");
          await settle();
        },
        async measure() { await settle(); return evaluate(measureExpression()); },
        async shot() { return Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"); },
      };
      return await fn(page);
    })(), timeoutMs, "The hidden test browser");
  } finally {
    try { ws?.close(); } catch { /* closed already */ }
    await stopBrowser(browser);
    await rmDirRetry(profile);
  }
}

/** One page in all three views: { ok, clips, unmeasured, shots: [{ view, buffer }] }. */
export async function checkPage(url, { views = CLIP_VIEWS, shots = false, ready = null, ...o } = {}) {
  return withTestPage(async (page) => {
    const measured = {}; const pictures = [];
    for (const v of views) {
      await page.view(v);
      await page.open(url); // a fresh load per size: some layouts only measure themselves at the start
      if (ready) await ready(page);
      measured[v.id] = await page.measure();
      if (shots) pictures.push({ view: v.id, buffer: await page.shot() });
    }
    return { ...clipReport(measured, { views }), shots: pictures };
  }, o);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--shots");
  const folder = at >= 0 ? args.splice(at, 2)[1] : null;
  const target = args.find((a) => a === "--demo" || !a.startsWith("--"));
  if (!target || (at >= 0 && !folder)) { console.error("usage: node scripts/clip_check.mjs <page.html | http://127.0.0.1:port/ | --demo> [--shots <folder>] [--json]"); process.exit(2); }
  let demo = null;
  try {
    let url = target; let ready = null;
    if (target === "--demo") {
      const { startDemo } = await import("./demo_server.mjs");
      demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
      url = `${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`;
      ready = async (page) => { for (let i = 0; i < 150 && !(await page.evaluate("Boolean(window.__hmd && document.querySelectorAll('#dock .dock-pane').length)")); i++) await sleep(100); await sleep(600); };
    } else if (!/^https?:\/\//.test(target)) url = pathToFileURL(path.resolve(target)).href;
    const r = await checkPage(url, { shots: Boolean(folder), ready, timeoutMs: 120_000 });
    if (folder) { fs.mkdirSync(folder, { recursive: true }); for (const s of r.shots) fs.writeFileSync(path.join(folder, `clip_${s.view}.png`), s.buffer); }
    if (args.includes("--json")) console.log(JSON.stringify({ ok: r.ok, clips: r.clips, unmeasured: r.unmeasured }, null, 2));
    else {
      for (const c of r.clips) console.log(`FAIL  ${clipText(c, CLIP_VIEWS.find((v) => v.id === c.view))}\n      ${c.selector}, cut by ${c.by}`);
      for (const v of r.unmeasured) console.log(`FAIL  ${v}: not completely measured`);
      console.log(r.ok ? "PASS: nothing is cut off at 100%, 130% and in a narrow window" : `FAIL: ${r.clips.length} cut-off edges`);
    }
    process.exitCode = r.ok ? 0 : r.unmeasured.length ? 2 : 1;
  } catch (e) { console.error(`The page could not be measured: ${e.message}`); process.exitCode = 2; } finally {
    if (demo) { await demo.close(); await rmDirRetry(demo.dataDir); }
  }
}
