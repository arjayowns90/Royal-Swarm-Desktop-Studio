// v2.15.0: the frame around a hidden test copy. One small server on 127.0.0.1 shows the copy inside a page of its own, at a fixed
// size and zoom, clicks one control when asked, measures cut-off edges (clip_check.mjs) and reports back. The page is opened as a
// background tab of the built-in Browser, so no second browser is started (BRW-03). The picture waits until the report is in.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pipeline, Transform } from "node:stream";
import { cssSize, measureClips } from "./clip_check.mjs";

const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".wasm": "application/wasm" };
const PIXEL = Buffer.from("R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", "base64");
const inJs = (v) => JSON.stringify(v).replace(/</g, "\\u003c");

/** The one stop error everything around a live test uses. */
const halted = () => Object.assign(new Error("Stopped."), { code: "cancelled" });

/**
 * Runs in the frame page. J: { size, open, click, report, secret, hook }. The tested page has the same origin (it could not be measured
 * otherwise), so it can reach this window. Therefore: the secret lives in this closure only, the script removes itself, and everything the
 * report goes through is taken or frozen before the tested page loads.
 */
async function driveFrame(J, measure) {
  document.currentScript.remove();
  const send = window.fetch.bind(window); const text = JSON.stringify; const later = window.setTimeout.bind(window);
  for (const p of [Object, Array, String, Number, Function, Promise, Map, Set, WeakSet, RegExp, Math, JSON, EventTarget, Node, Element, HTMLElement, HTMLIFrameElement, Document]) { if (p.prototype) Object.freeze(p.prototype); Object.freeze(p); }
  const wait = (ms) => new Promise((r) => later(r, ms));
  const frame = document.querySelector("iframe");
  const fit = () => { const k = Math.min(innerWidth / J.size.width, innerHeight / J.size.height); frame.style.transform = `scale(${k})`; };
  fit(); addEventListener("resize", fit);
  const out = { errors: [] };
  const heard = new WeakSet(); // documents that are listened to already
  const note = (m) => { const t = String(m || "error").slice(0, 300); if (out.errors.length < 10 && !/service ?worker/i.test(t)) out.errors.push(t); }; // no service worker in a test copy: see below
  const watch = (w) => {
    if (!w || heard.has(w.document)) return;
    heard.add(w.document);
    w.addEventListener("error", (e) => note(e.message)); w.addEventListener("unhandledrejection", (e) => note(e.reason?.message || e.reason));
  };
  Object.defineProperty(window, J.hook, { value: () => { try { watch(frame.contentWindow); } catch { /* not a page of the copy */ } } }); // called by the first script of every page
  try {
    const loaded = new Promise((r) => { frame.onload = r; });
    frame.src = J.open;
    await Promise.race([loaded, wait(15000)]);
    watch(frame.contentWindow); // a page the first script could not be put into
    const settle = async () => { try { await frame.contentDocument.fonts?.ready; } catch { /* no fonts */ } await wait(700); };
    await settle();
    if (J.click) {
      const doc = frame.contentDocument;
      const el = doc.querySelector(J.click);
      const link = el?.closest("a[href]");
      const away = link && (link.target === "_blank" || new URL(link.href, frame.contentWindow.location.href).origin !== location.origin);
      const box = el?.getBoundingClientRect();
      const modal = doc.querySelector("dialog:modal");
      if (!el || !box.width || !box.height || el.checkVisibility?.({ visibilityProperty: true }) === false) out.missed = "this control is not there at this size";
      else if (el.matches(":disabled") || el.closest('[aria-disabled="true"]')) out.missed = "this control is switched off";
      else if (el.closest("[inert]") || (modal && !modal.contains(el)) || frame.contentWindow.getComputedStyle(el).pointerEvents === "none") out.missed = "this control cannot be clicked right now";
      else if (away) out.missed = "this link leaves the test copy";
      else { el.click(); await settle(); }
    }
    out.measured = measure(frame.contentDocument);
    out.title = frame.contentDocument.title;
  } catch (e) { out.error = String(e?.message || e).slice(0, 300); }
  await send(J.report, { method: "POST", headers: { "X-Live-Report": J.secret }, body: text(out) }).catch(() => {});
}

const HEAD_RE = /^(?:\u00ef\u00bb\u00bf)?(?:\s|<!--[\s\S]*?-->|<!doctype[^>]*>)*(?:<html(?:\s(?:"[^"]*"|'[^']*'|[^"'>])*)?>(?:\s|<!--[\s\S]*?-->)*)?(?:<head(?:\s(?:"[^"]*"|'[^']*'|[^"'>])*)?>)?/i;
/** Puts the listener in front of every script of an HTML page. Bytes in, bytes out: only plain ASCII is added. */
export function withListener(buffer, hook) {
  if (buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))) return buffer; // UTF-16
  const html = buffer.toString("latin1");
  const at = HEAD_RE.exec(html)[0].length;
  return Buffer.from(`${html.slice(0, at)}<script>try{parent[${JSON.stringify(hook)}]()}catch{}document.currentScript.remove()</script>${html.slice(at)}`, "latin1");
}
/** The same for a page that arrives in pieces: only its beginning is held back. */
function listenerStream(hook) {
  let head = [];
  const flush = (self) => { const b = Buffer.concat(head); head = null; if (b.length) self.push(withListener(b, hook)); };
  return new Transform({
    transform(chunk, _enc, cb) {
      if (!head) return cb(null, chunk);
      head.push(chunk);
      const b = Buffer.concat(head);
      if (b.length >= 16_384 || /<(?:head|body|script)[\s>]/i.test(b.toString("latin1"))) flush(this);
      return cb();
    },
    flush(cb) { if (head) flush(this); cb(); },
  });
}

/** What a page of the copy may send to the frame: nothing that forbids being shown inside it. */
function passHeaders(headers) {
  const out = { ...headers };
  for (const k of ["x-frame-options", "content-security-policy", "content-security-policy-report-only", "cross-origin-opener-policy", "cross-origin-embedder-policy"]) delete out[k];
  return out;
}

/**
 * source: { dir } = plain files, or { origin } = a running preview on 127.0.0.1.
 * -> { origin, look({ view, open, click }), sheet(html), pictureUrl, close() }
 * look() needs shoot(url) -> Buffer (the built-in Browser) and gives { buffer, measured, missed, errors, error }. signal ends a running look.
 */
export async function createLiveHarness({ source, shoot, reportMs = 45_000, signal = null }) {
  const key = `__qa_${crypto.randomBytes(12).toString("hex")}`;
  const hook = `${key}_seen`;
  const jobs = new Map(); // id -> { page, done, wait }
  const root = source.dir ? fs.realpathSync.native(source.dir) : null;
  const target = source.origin ? new URL(source.origin) : null;
  if (target && !["127.0.0.1", "localhost"].includes(target.hostname)) throw new Error("A test copy must run on this PC");
  const send = (res, code, type, body) => { res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };

  function fromFolder(req, res, pathname) {
    let file;
    try {
      file = path.resolve(root, `.${decodeURIComponent(pathname)}`);
      if (fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
      file = fs.realpathSync.native(file);
    } catch { return send(res, 404, "text/plain", "not found"); }
    const rel = path.relative(root, file);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return send(res, 404, "text/plain", "not found");
    const type = TYPES[path.extname(file).toLowerCase()] || "application/octet-stream";
    const body = fs.readFileSync(file);
    return send(res, 200, type, type.startsWith("text/html") ? withListener(body, hook) : body);
  }
  function fromPreview(req, res) {
    const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host, ...(req.headers.origin ? { origin: target.origin } : {}), ...(req.headers.referer ? { referer: `${target.origin}/` } : {}), ...(/text\/html/.test(String(req.headers.accept || "")) ? { "accept-encoding": "identity" } : {}) } }, (r) => {
      const headers = passHeaders(r.headers);
      const page = req.method !== "HEAD" && ![204, 304].includes(r.statusCode) && /^text\/html/i.test(String(headers["content-type"] || "")) && !headers["content-encoding"];
      if (page) delete headers["content-length"];
      if (headers.location) headers.location = String(headers.location).replace(target.origin, "");
      res.writeHead(r.statusCode || 502, headers);
      if (page) pipeline(r, listenerStream(hook), res, () => {}); else pipeline(r, res, () => {});
    });
    up.on("error", () => { if (!res.headersSent) send(res, 502, "text/plain", "the test copy does not answer"); else res.destroy(); });
    res.on("close", () => up.destroy());
    pipeline(req, up, () => {});
  }

  const server = http.createServer((req, res) => {
    const host = String(req.headers.host || "");
    if (host !== `127.0.0.1:${server.address()?.port}`) return send(res, 403, "text/plain", "wrong host");
    // a page from somewhere else gets nothing, and nothing of it is passed on: the preview would take the rewritten headers for its own
    const from = req.headers.origin; const site = req.headers["sec-fetch-site"]; const dest = req.headers["sec-fetch-dest"];
    if (from !== undefined && from !== `http://${host}`) return send(res, 403, "text/plain", "wrong origin");
    let pathname; try { ({ pathname } = new URL(req.url, "http://127.0.0.1")); } catch { return send(res, 400, "text/plain", "bad address"); }
    const [, first, what, id] = pathname.split("/");
    const job = first === key ? jobs.get(id) : null;
    if (what === "page" && job) { // holds the secret of its report: only for the tab itself, never for a script or a frame of the tested page
      if ((dest !== undefined && dest !== "document") || (site !== undefined && site !== "none" && (job.served || site === "same-origin"))) return send(res, 403, "text/plain", "not for this page");
      job.served = true;
      return send(res, 200, "text/html; charset=utf-8", job.page);
    }
    if (site === "cross-site" || site === "same-site") return send(res, 403, "text/plain", "wrong origin");
    if (req.headers["service-worker"]) return send(res, 403, "text/plain", "no service worker in a test copy"); // it could read and answer for the frame page
    if (first !== key) return root ? fromFolder(req, res, pathname) : fromPreview(req, res);
    if (!job) return send(res, 404, "text/plain", "gone");
    if (what === "hold") { job.wait.then(() => send(res, 200, "image/gif", PIXEL)); return undefined; } // keeps the page "loading", so the picture shows the measured state
    if (what === "report" && req.method === "POST") {
      const given = Buffer.from(String(req.headers["x-live-report"] || "")); const real = Buffer.from(job.secret);
      if (from === undefined || given.length !== real.length || !crypto.timingSafeEqual(given, real)) return send(res, 403, "text/plain", "not the report of this test");
      const parts = []; let size = 0;
      req.on("data", (c) => { size += c.length; if (size > MAX_REPORT_BYTES) req.destroy(); else parts.push(c); });
      req.on("end", () => { let v; try { v = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { v = { error: "the report was not readable" }; } send(res, 200, "text/plain", "ok"); job.done(v); });
      return undefined;
    }
    return send(res, 404, "text/plain", "gone");
  });
  await new Promise((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", ok); });
  server.on("clientError", (e, s) => s.destroy());
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function show(page, reports) {
    if (signal?.aborted) throw halted();
    const id = crypto.randomBytes(8).toString("hex"); const secret = crypto.randomBytes(24).toString("hex");
    let done; const wait = new Promise((r) => { done = r; });
    let stop; const ended = new Promise((_, no) => { stop = () => no(halted()); }); ended.catch(() => {});
    signal?.addEventListener("abort", stop, { once: true });
    jobs.set(id, { page: page(id, secret), done, wait, secret, served: false });
    let timer = null;
    if (reports) timer = setTimeout(() => done({ error: "the test copy did not answer in time" }), reportMs);
    else done(null);
    try {
      const buffer = await Promise.race([shoot(`${origin}/${key}/page/${id}`), ended]);
      return { buffer: buffer || null, report: await Promise.race([wait, ended]) };
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", stop); done(null); jobs.delete(id); }
  }
  return {
    origin,
    async look({ view, open = "/", click = null }) {
      const at = new URL(open, origin);
      if (at.origin !== origin) throw new Error("Only pages of the test copy can be opened");
      const size = cssSize(view);
      const { buffer, report } = await show((id, secret) => `<!doctype html><meta charset="utf-8"><title>Live test</title><style>html,body{margin:0;height:100%;overflow:hidden;background:#000}iframe{border:0;width:${size.width}px;height:${size.height}px;transform-origin:0 0;background:#fff}#hold{position:absolute;width:1px;height:1px;opacity:0}</style><iframe></iframe><img id="hold" src="/${key}/hold/${id}" alt=""><script>(${driveFrame.toString()})(${inJs({ size, open: at.pathname + at.search + at.hash, click, report: `/${key}/report/${id}`, secret, hook })}, ${measureClips.toString()})</script>`, true);
      return { buffer, measured: report?.measured || null, missed: report?.missed || null, errors: report?.errors || [], title: report?.title || "", error: report?.error || (report ? null : "the test copy did not answer") };
    },
    /** A picture of a page we wrote ourselves, e.g. the contact sheet. */
    sheet: async (html) => (await show(() => html, false)).buffer,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
  };
}
