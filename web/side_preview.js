// v1.2.2 Side Preview Panel (#sidePreview): a closable, resizable drawer docked on the right of the Chat pane.
//  - image mode: any local image / chat attachment, Fit ⇄ 100 % ⇄ zoom (buttons, mouse wheel, double-click), file name +
//    natural dimensions, and quick "Open in Explorer" / "Open in Default app" / "Close" buttons.
//  - thread mode ("Split into side pane"): a read-only transcript of another thread next to the current chat.
// The chat column shrinks while it is open (#view-chat.sp-open + --sp-w), so nothing is covered.
// v1.2.18 Wave 3: annotation mode (annotateImage / the header "Annotate" button) adds a slim tool bar (Pen, Arrow, Box,
// Comment, 4 ink colors, Undo, Clear), a pixel-aligned drawing canvas over the image (web/image_annotator.js), numbered
// comment pins and a compact comment list. Every change is reported through onAnnotate(target, state, img).

import { beginResize } from "./hold_move.js";
import { frameCoalescer, cssZoom } from "./hold_move.js"; // v1.2.13: one --sp-w write per animation frame
import { wheelFactor, nextScale, trackSpace } from "./image_zoom.js"; // v2.12.1 (MNU-13): plain wheel zoom
import { pinToBottom } from "./render_utils.js"; // v1.2.13: transcript bottom settles with content-visibility
import { createImageAnnotator, ANNO_COLORS, ANNO_COLOR_NAMES } from "./image_annotator.js"; // v1.2.18 Wave 3

const ANNO_ICONS = {
  pen: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13l1-3.5L11 2.5l2.5 2.5L6.5 12z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
  arrow: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13L12.5 3.5M7 3.5h5.5V9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  box: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  comment: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14.5s-4.5-4-4.5-7.5a4.5 4.5 0 019 0c0 3.5-4.5 7.5-4.5 7.5z" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="7" r="1.5" fill="currentColor"/></svg>',
};
const ANNO_LABELS = { pen: "Pen", arrow: "Arrow", box: "Box", comment: "Comment" };
const ANNO_TIPS = { pen: "Pen: freehand sketch", arrow: "Arrow: drag from tail to tip", box: "Box: drag a highlight rectangle", comment: "Comment: click the image to drop a numbered pin" };
export const ANNOTATE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13l1-3.5L11 2.5l2.5 2.5L6.5 12z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M2.5 14.5h11" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" opacity=".6"/></svg>';

export const SP_MIN = 260; export const SP_MAX_FRAC = 0.72; const ZOOMS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];

const CODE_TOK_RE = /(\/\/.*$|#.*$)|("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\\r\n])*`)|\b(const|let|var|function|return|async|await|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|import|export|from|default|true|false|null|undefined|fn|pub|struct|enum|impl|match|use|def|elif|pass|None|True|False)\b|\b(\d+(?:\.\d+)?)\b/g;

/** Pure: lightweight, XSS-safe single-line syntax highlighter (single-pass tokenizing, HTML-escapes every slice). */
export function highlightCodeLine(line, escFn) {
  const s = String(line ?? "");
  let out = "";
  let last = 0;
  CODE_TOK_RE.lastIndex = 0;
  let m;
  while ((m = CODE_TOK_RE.exec(s))) {
    if (m.index > last) out += escFn(s.slice(last, m.index));
    const cls = m[1] ? "sp-tok-cmt" : m[2] ? "sp-tok-str" : m[3] ? "sp-tok-kw" : "sp-tok-num";
    out += `<span class="${cls}">${escFn(m[0])}</span>`;
    last = m.index + m[0].length;
  }
  if (last < s.length) out += escFn(s.slice(last));
  return out;
}

export function createSidePreview(root, { host, esc, imageUrl, nameOf, onExplorer, onDefault, onOpenThread, onImageMenu, onAnnotate, annotationFor, onAnnotateMode, onUserResize, onCopyText, onAttachFile, storage = globalThis.localStorage } = {}) {
  const $ = (s) => root.querySelector(s);
  const title = $("#spTitle"); const meta = $("#spMeta"); const tools = $("#spTools"); const body = $("#spBody"); const grip = $("#spGrip");
  let mode = null; let target = null; let threadId = null; let codeState = null; let zoom = "fit"; let unpin = null;
  let annotator = null; let annoTool = "pen"; let annoColor = ANNO_COLORS[0]; // v1.2.18 Wave 3 (tool / ink kept across images)
  root.tabIndex = -1; // focusable (Ctrl+Z undo while annotating) but never a Tab stop / pane-drag exclusion

  const savedW = Number(storage?.getItem?.("hmd_sp_w")) || 0;
  let dragScale = 1;
  // v2.12.1 (MNU-13): the chat's own zoom (--pane-zoom on the host) is cancelled on this panel, so its px are the app's px
  const outerZoom = () => cssZoom(host) / (Number(host.style.getPropertyValue("--pane-zoom")) || 1);
  const maxWidth = () => Math.max(SP_MIN, Math.round(((host.getBoundingClientRect().width / outerZoom()) || 900) * SP_MAX_FRAC));
  const setWidth = (w, max = maxWidth()) => {
    const px = Math.round(Math.max(SP_MIN, Math.min(max, w / dragScale)));
    host.style.setProperty("--sp-w", `${px}px`);
    return px;
  };
  setWidth(savedW || 420);

  // v1.2.18: onAnnotateMode(true) once annotation starts, onAnnotateMode(false) once it ends (Done, another view, close)
  // - re-annotating another image while already annotating reports nothing, so the caller's layout snapshot is kept.
  let annoMode = false;
  function setAnnoMode(on) {
    if (annoMode === Boolean(on)) return;
    annoMode = Boolean(on);
    try { onAnnotateMode?.(annoMode); } catch (e) { console.warn("[side preview] onAnnotateMode", e); }
  }
  function show() { root.hidden = false; host.classList.add("sp-open"); }
  function close() {
    root.hidden = true; host.classList.remove("sp-open");
    endAnnotation(); setAnnoMode(false);
    mode = null; target = null; threadId = null; codeState = null; body.innerHTML = ""; tools.innerHTML = "";
  }
  function endAnnotation() {
    annotator?.destroy(); annotator = null;
    body.classList.remove("anno"); root.classList.remove("annotating");
    for (const el of root.querySelectorAll(".sp-comment-pop")) el.remove();
  }

  function applyZoom() {
    const img = body.querySelector("img"); if (!img) return;
    const stage = body.querySelector(".sp-stage");
    stage.classList.toggle("fit", zoom === "fit");
    if (annotator && img.naturalWidth) { // annotation: explicit px sizes so the drawing canvas tracks the image exactly
      const k = zoom === "fit" ? Math.max(0.02, Math.min((stage.clientWidth - 24) / img.naturalWidth, (stage.clientHeight - 24) / img.naturalHeight)) : zoom;
      img.style.width = `${Math.max(1, Math.round(img.naturalWidth * k))}px`; img.style.height = `${Math.max(1, Math.round(img.naturalHeight * k))}px`;
      annotator.syncSize();
    } else if (zoom === "fit") { img.style.width = ""; img.style.height = ""; }
    else if (img.naturalWidth) { img.style.width = `${Math.round(img.naturalWidth * zoom)}px`; img.style.height = "auto"; }
    const z = tools.querySelector("[data-sp-z]"); if (z) z.textContent = zoom === "fit" ? "Fit" : `${Math.round(zoom * 100)}%`;
  }
  /** The scale on screen right now (Fit included): 1 = the picture's own pixels. */
  function scaleNow(img) {
    if (zoom !== "fit") return zoom;
    return annotator ? (img.clientWidth / img.naturalWidth || 1) : Math.min(1, img.clientWidth / img.naturalWidth || 1);
  }
  function stepZoom(dir) {
    const img = body.querySelector("img.sp-img"); if (!img?.naturalWidth) return;
    const cur = scaleNow(img);
    const next = dir > 0 ? ZOOMS.find((z) => z > cur + 1e-3) : [...ZOOMS].reverse().find((z) => z < cur - 1e-3);
    zoomTo(img, next ?? cur);
  }
  /** v2.12.1: change the zoom and keep the picture point under (x, y) in place (default: the middle of the panel). */
  function zoomTo(img, next, x = null, y = null) {
    const box = body.getBoundingClientRect(); const r = img.getBoundingClientRect();
    const cx = Math.max(r.left, Math.min(r.right, x ?? box.left + box.width / 2)); const cy = Math.max(r.top, Math.min(r.bottom, y ?? box.top + box.height / 2));
    const fx = r.width ? (cx - r.left) / r.width : 0.5; const fy = r.height ? (cy - r.top) / r.height : 0.5;
    zoom = next; applyZoom();
    const host = panHost(); if (!host) return;
    const n = img.getBoundingClientRect();
    panBy(host, n.left + fx * n.width - cx, n.top + fy * n.height - cy);
  }
  /** Wheel over the picture: one smooth step per notch between 10 % and 800 %; it lands exactly on 100 % when it passes it. */
  function wheelZoom(e) {
    const img = body.querySelector("img.sp-img"); if (!img?.naturalWidth) return;
    const cur = scaleNow(img);
    zoomTo(img, nextScale(cur, wheelFactor(e), { min: Math.min(ZOOMS[0], cur), max: ZOOMS.at(-1) }), e.clientX, e.clientY);
    annotator?.syncSize(); // an open comment box follows its pin
  }

  /** v2.3 MNU-08: the box a zoomed (un-fit) image pans in - .sp-body normally, the stage while annotating - or null at Fit.
   *  Both are overflow: hidden (no scrollbar ever renders); scrollLeft / scrollTop still move them programmatically. */
  function panHost() {
    const st = body.querySelector(".sp-stage"); if (!st || st.classList.contains("fit")) return null;
    return body.classList.contains("anno") ? st : body;
  }
  function panBy(host, dx, dy) { const z = cssZoom(host); host.scrollLeft += dx / z; host.scrollTop += dy / z; }

  /** Show an image link target (local path, file:/// path or /api/attachments/...). */
  function showImage(t, { annotate = false, initialState = null } = {}) {
    endAnnotation();
    mode = "image"; target = t; threadId = null; zoom = "fit";
    const name = nameOf(t); const local = !/^(?:data|blob):/i.test(String(t));
    title.textContent = name; title.dataset.tip = local ? t : name; meta.textContent = "loading…";
    tools.innerHTML = `<button type="button" data-sp="zout" aria-label="Zoom out" data-tip="Zoom out (mouse wheel)">−</button>`
      + `<button type="button" data-sp="fit" data-sp-z data-tip="Toggle Fit / 100 % (double-click the image)">Fit</button>`
      + `<button type="button" data-sp="zin" aria-label="Zoom in" data-tip="Zoom in (mouse wheel)">+</button>`
      + `<span class="sp-sep"></span><button type="button" data-sp="annotate" class="sp-annotate-btn${annotate ? " on" : ""}" aria-pressed="${annotate}" data-tip="${annotate ? "Done annotating (the sketch stays queued for your next message)" : "Annotate: sketch and pin comments, queued to your next message"}">${ANNOTATE_ICON}<span class="lbl"> ${annotate ? "Done" : "Annotate"}</span></button>`
      + (local ? `<span class="sp-sep"></span><button type="button" data-sp="explorer" data-tip="Open in File Explorer">📂<span class="lbl"> Explorer</span></button>`
      + `<button type="button" data-sp="default" data-tip="Open in the default app">↗<span class="lbl"> Default app</span></button>` : "");
    body.innerHTML = annotate
      ? `${annoBarHtml()}<div class="sp-stage fit anno"><div class="sp-img-wrap"><img class="sp-img" alt="${esc(name)}" draggable="false"></div></div><div class="sp-anno-list" hidden></div>`
      : `<div class="sp-stage fit"><img class="sp-img" alt="${esc(name)}" draggable="false"></div>`;
    const img = body.querySelector("img");
    if (annotate) {
      body.classList.add("anno"); root.classList.add("annotating");
      annotator = createImageAnnotator({ wrap: body.querySelector(".sp-img-wrap"), img, esc, initialState,
        onChange: (state) => { renderAnnoList(); onAnnotate?.(t, state, img); } });
      annotator.setTool(annoTool); annotator.setColor(annoColor); syncAnnoBar(); renderAnnoList();
    }
    img.onload = () => { meta.textContent = `${img.naturalWidth} × ${img.naturalHeight}`; applyZoom(); };
    img.onerror = () => { endAnnotation(); setAnnoMode(false); meta.textContent = ""; body.innerHTML = `<div class="sp-err">Could not load this image.<br><span class="muted">${esc(t)}</span></div>`; };
    img.src = imageUrl(t);
    show();
    setAnnoMode(annotate);
  }
  /** v1.2.18 Wave 3: open `t` in annotation mode, restoring { strokes, comments } when given. */
  function annotateImage(t, initialState = null) { showImage(t, { annotate: true, initialState: initialState || annotationFor?.(t) || null }); root.focus({ preventScroll: true }); }

  function annoBarHtml() {
    return `<div class="sp-anno-bar" role="toolbar" aria-label="Annotation tools">`
      + Object.keys(ANNO_LABELS).map((k) => `<button type="button" class="sp-anno-tool" data-anno-tool="${k}" aria-label="${ANNO_LABELS[k]}" aria-pressed="false" data-tip="${ANNO_TIPS[k]}">${ANNO_ICONS[k]}<span class="albl">${ANNO_LABELS[k]}</span></button>`).join("")
      + `<span class="sp-sep"></span>`
      + ANNO_COLORS.map((c) => `<button type="button" class="sp-swatch" data-anno-color="${c}" style="--sw:${c}" aria-label="${ANNO_COLOR_NAMES[c]} ink" aria-pressed="false" data-tip="${ANNO_COLOR_NAMES[c]}"></button>`).join("")
      + `<span class="sp-sep"></span>`
      + `<button type="button" class="sp-anno-act" data-anno="undo" aria-label="Undo" data-tip="Undo the last stroke or comment (Ctrl+Z)">↶<span class="albl"> Undo</span></button>`
      + `<button type="button" class="sp-anno-act" data-anno="clear" aria-label="Clear" data-tip="Clear every stroke and comment">✕<span class="albl"> Clear</span></button>`
      + `</div>`;
  }
  function syncAnnoBar() {
    for (const b of body.querySelectorAll("[data-anno-tool]")) { const on = b.dataset.annoTool === annoTool; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); }
    for (const b of body.querySelectorAll("[data-anno-color]")) { const on = b.dataset.annoColor === annoColor; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); }
  }
  function renderAnnoList() {
    const list = body.querySelector(".sp-anno-list"); if (!list || !annotator) return;
    const { comments } = annotator.getState();
    list.hidden = !comments.length;
    list.innerHTML = comments.map((c, i) => `<div class="sp-anno-row" data-anno-edit="${esc(c.id)}" role="button" tabindex="0" data-tip="Edit comment ${i + 1}"><span class="sp-anno-n" style="--pin:${esc(c.color)}">#${i + 1}</span><span class="sp-anno-txt">${esc(c.text)}</span><button type="button" class="sp-anno-del" data-anno-del="${esc(c.id)}" aria-label="Delete comment ${i + 1}">×</button></div>`).join("");
  }
  /** v1.2.18 Wave 3: replace the annotation on `t` (if it is the one being edited) without reporting a change. */
  function resetAnnotation(t, state = null) {
    if (!annotator || target !== t) return false;
    annotator.setState(state || { strokes: [], comments: [] }); renderAnnoList(); return true;
  }

  /** Show a read-only transcript of another thread ({ id, title, html }). */
  function showThread({ id, title: name, html }) {
    const same = mode === "thread" && threadId === id && !root.hidden;
    const prevTop = body.scrollTop;
    endAnnotation();
    mode = "thread"; threadId = id; target = null;
    title.textContent = name || "Thread"; title.dataset.tip = name || ""; meta.textContent = "side pane · read-only";
    tools.innerHTML = `<button type="button" data-sp="openthread" data-tip="Open this thread in the main chat">→<span class="lbl"> Open</span></button>`;
    body.innerHTML = `<div class="sp-thread chat">${html || '<div class="empty">No messages yet.</div>'}</div>`;
    setAnnoMode(false);
    unpin?.(); unpin = null;
    if (same) body.scrollTop = prevTop; else unpin = pinToBottom(body); // a live refresh keeps the reading position (v1.2.34: also at the end)
    show();
  }

  /** v1.3.0: Read-only in-app Code Viewer inside #sidePreview (line numbers, syntax tinting, Copy Path, Attach @file). */
  function showCode({ path: absPath, relPath, name, text = "", size = 0 } = {}) {
    endAnnotation();
    unpin?.(); unpin = null;
    mode = "code"; target = absPath || relPath || ""; threadId = null;
    const displayPath = relPath || name || absPath || "file";
    const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
    codeState = { path: absPath || displayPath, relPath: relPath || displayPath, text: String(text ?? "") };
    title.textContent = name || nameOf(displayPath);
    title.dataset.tip = absPath || displayPath;
    const kb = size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`;
    meta.textContent = `${lines.length} line${lines.length === 1 ? "" : "s"} · ${kb}`;
    tools.innerHTML = `<button type="button" data-sp="copy-path" data-tip="Copy file path">⧉<span class="lbl"> Copy Path</span></button>`
      + `<button type="button" data-sp="attach-file" data-tip="Insert @${esc(displayPath)} into the chat composer">+<span class="lbl"> Attach @file</span></button>`;
    const rows = lines.slice(0, 6000).map((ln, idx) => `<div class="sp-code-line"><span class="sp-ln">${idx + 1}</span><span class="sp-lc">${highlightCodeLine(ln, esc) || " "}</span></div>`).join("");
    body.innerHTML = `<div class="sp-code-wrap" role="region" aria-label="Code viewer">${rows}</div>`;
    setAnnoMode(false);
    show();
  }

  /** v2.3 Explorer / Default-app buttons for a local file shown in the panel (never for data: / blob: / attachments). */
  const localActs = (t) => (t && !/^(?:data|blob):/i.test(String(t)) && !String(t).startsWith("/api/attachments/")
    ? `<span class="sp-sep"></span><button type="button" data-sp="explorer" data-tip="Open in File Explorer">📂<span class="lbl"> Explorer</span></button>`
      + `<button type="button" data-sp="default" data-tip="Open in the default app">↗<span class="lbl"> Default app</span></button>` : "");

  /** v2.3 Chat Links: play an audio / video file inside the panel (`url` is the token-protected /api/file/media URL). */
  function showMedia({ target: t, url, name, kind = "video" } = {}) {
    endAnnotation(); unpin?.(); unpin = null;
    mode = "media"; target = t || ""; threadId = null; codeState = null;
    const nm = name || nameOf(t); title.textContent = nm; title.dataset.tip = t || nm; meta.textContent = kind === "audio" ? "audio" : "video";
    tools.innerHTML = localActs(t);
    body.innerHTML = kind === "audio"
      ? `<div class="sp-media sp-media-audio"><div class="sp-media-ico" aria-hidden="true">♪</div><div class="sp-media-name">${esc(nm)}</div><audio class="sp-audio" controls preload="metadata"></audio></div>`
      : `<div class="sp-media"><video class="sp-video" controls preload="metadata" playsinline></video></div>`;
    const el = body.querySelector(kind === "audio" ? "audio" : "video");
    el.addEventListener("loadedmetadata", () => {
      const d = Number.isFinite(el.duration) ? `${Math.floor(el.duration / 60)}:${String(Math.floor(el.duration % 60)).padStart(2, "0")}` : "";
      meta.textContent = [kind === "video" && el.videoWidth ? `${el.videoWidth} × ${el.videoHeight}` : kind, d].filter(Boolean).join(" · ");
    });
    el.addEventListener("error", () => showInfo({ target: t, name: nm, message: "This file can't be played here (unsupported format or outside your project folders)." }));
    el.src = url;
    setAnnoMode(false);
    show();
  }
  /** v2.3 Chat Links: rendered Markdown (`html` must already be safe, e.g. renderMarkdown() output). */
  function showMarkdown({ path: absPath, relPath, name, html = "", size = 0 } = {}) {
    endAnnotation(); unpin?.(); unpin = null;
    mode = "markdown"; target = absPath || relPath || ""; threadId = null;
    codeState = { path: absPath || relPath || name || "", relPath: relPath || name || "", text: "" };
    title.textContent = name || nameOf(target); title.dataset.tip = target;
    meta.textContent = `Markdown · ${size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`}`;
    tools.innerHTML = `<button type="button" data-sp="copy-path" data-tip="Copy file path">⧉<span class="lbl"> Copy Path</span></button>` + localActs(target);
    body.innerHTML = `<div class="sp-md msg-body" role="region" aria-label="Markdown preview">${html}</div>`;
    setAnnoMode(false);
    show();
  }
  /** v2.3 Chat Links: a binary / unsupported / unreadable file - a clean info card with Explorer / Default app. */
  function showInfo({ target: t, name, message = "No preview for this file type." } = {}) {
    endAnnotation(); unpin?.(); unpin = null;
    mode = "info"; target = t || ""; threadId = null; codeState = null;
    const nm = name || nameOf(t); title.textContent = nm; title.dataset.tip = t || nm; meta.textContent = "";
    tools.innerHTML = localActs(t);
    const local = Boolean(localActs(t));
    body.innerHTML = `<div class="sp-info"><div class="sp-info-ico" aria-hidden="true">📄</div><div class="sp-info-name">${esc(nm)}</div><div class="sp-info-msg">${esc(message)}</div>`
      + (local ? `<div class="sp-info-acts"><button type="button" class="btn sm" data-sp="explorer">📂 Show in Explorer</button><button type="button" class="btn sm" data-sp="default">↗ Open in default app</button></div>` : "")
      + `<div class="sp-info-path muted">${esc(t || "")}</div></div>`;
    setAnnoMode(false);
    show();
  }

  root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-sp]"); if (!b) return;
    const k = b.dataset.sp;
    if (k === "close") close();
    else if (k === "annotate" && mode === "image" && target) { if (annotator) showImage(target); else annotateImage(target, null); }
    else if (k === "fit") { zoom = zoom === "fit" ? 1 : "fit"; applyZoom(); }
    else if (k === "zin") stepZoom(1);
    else if (k === "zout") stepZoom(-1);
    else if (k === "explorer" && target) onExplorer?.(target);
    else if (k === "default" && target) onDefault?.(target);
    else if (k === "openthread" && threadId) onOpenThread?.(threadId);
    else if (k === "copy-path" && codeState) onCopyText?.(codeState.path, "file path");
    else if (k === "attach-file" && codeState) onAttachFile?.(codeState.relPath);
  });
  // v1.2.18 Wave 3: annotation tool bar, comment list and Ctrl+Z (undo) while the panel has focus
  body.addEventListener("click", (e) => {
    if (!annotator) return;
    const tb = e.target.closest("[data-anno-tool]");
    if (tb) { annoTool = tb.dataset.annoTool; annotator.setTool(annoTool); syncAnnoBar(); return; }
    const cb = e.target.closest("[data-anno-color]");
    if (cb) { annoColor = cb.dataset.annoColor; annotator.setColor(annoColor); syncAnnoBar(); return; }
    const ab = e.target.closest("[data-anno]");
    if (ab) { if (ab.dataset.anno === "undo") annotator.undo(); else if (ab.dataset.anno === "clear") annotator.clear(); renderAnnoList(); return; }
    const del = e.target.closest("[data-anno-del]");
    if (del) { e.stopPropagation(); annotator.deleteComment(del.dataset.annoDel); return; }
    const row = e.target.closest("[data-anno-edit]");
    if (row) annotator.openComment(row.dataset.annoEdit);
  });
  root.addEventListener("keydown", (e) => {
    if (!annotator || e.isComposing) return;
    if (e.target.closest?.("textarea, input, [contenteditable]")) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") { e.preventDefault(); e.stopPropagation(); annotator.undo(); renderAnnoList(); }
    else if ((e.key === "Enter" || e.key === " ") && e.target.closest?.("[data-anno-edit]")) { e.preventDefault(); annotator.openComment(e.target.closest("[data-anno-edit]").dataset.annoEdit); }
  });
  if (typeof globalThis.ResizeObserver === "function") new globalThis.ResizeObserver(() => { if (annotator && zoom === "fit") applyZoom(); }).observe(body);
  body.addEventListener("scroll", () => annotator?.syncSize(), true); // keep an open comment box next to its pin
  body.addEventListener("dblclick", (e) => { if (mode === "image" && e.target.closest(".sp-img")) { zoom = zoom === "fit" ? 1 : "fit"; applyZoom(); } });
  // v2.12.1 (MNU-13): the wheel over the picture zooms the picture, with or without Ctrl. Ctrl + wheel anywhere on this
  // panel stops here, so the chat behind it (whose pane this drawer sits in) never changes size.
  root.addEventListener("wheel", (e) => {
    if (e.altKey) return; // the app-wide lens
    const onPicture = mode === "image" && Boolean(e.target.closest?.(".sp-stage"));
    if (!onPicture && !e.ctrlKey) return; // lists, transcripts and code scroll as usual
    e.preventDefault(); e.stopPropagation();
    if (!onPicture || drag || annotator?.drawing) return;
    if (e.deltaY && (!e.shiftKey || e.ctrlKey)) { wheelZoom(e); return; }
    const host = panHost(); if (!host) return; // fit: nothing to pan
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? host.clientHeight : 1;
    panBy(host, (e.deltaX || e.deltaY) * k, 0); // Shift + wheel: sideways
  }, { passive: false });
  // v2.3 MNU-08: drag a zoomed image to pan it on both axes (touch too). While annotating the left button draws, so the
  // middle button or Space + drag pans (v2.12.1); this runs in the capture phase, before the drawing canvas sees the press.
  let drag = null;
  const space = trackSpace(root, { active: () => Boolean(annotator) });
  body.addEventListener("mousedown", (e) => { if (e.button === 1 && mode === "image" && e.target.closest?.(".sp-stage")) e.preventDefault(); }); // no autoscroll
  body.addEventListener("pointerdown", (e) => {
    if (mode !== "image" || drag || !e.target.closest?.(".sp-stage")) return;
    const pan = e.button === 1 || (e.button === 0 && (annotator ? space.held : Boolean(e.target.closest(".sp-img"))));
    const host = pan && panHost();
    if (pan && annotator) { e.preventDefault(); e.stopPropagation(); } // at Fit there is nothing to pan, but it is never a stroke either
    if (!host) return;
    e.preventDefault();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, host };
    // captured on the pressed element (not the body), so the double-click that goes back to Fit still reaches the picture
    try { e.target.setPointerCapture?.(e.pointerId); } catch { /* pointer already gone */ }
    body.classList.add("sp-panning");
  }, { capture: true });
  body.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    panBy(drag.host, drag.x - e.clientX, drag.y - e.clientY);
    drag.x = e.clientX; drag.y = e.clientY;
  });
  const endDrag = (e) => { if (!drag || (e && e.pointerId !== drag.id)) return; drag = null; body.classList.remove("sp-panning"); };
  body.addEventListener("pointerup", endDrag);
  body.addEventListener("pointercancel", endDrag);
  root.addEventListener("keydown", (e) => {
    if (mode !== "image" || e.ctrlKey || e.altKey || e.metaKey || e.target.closest?.("textarea, input, [contenteditable]")) return;
    const step = { ArrowLeft: [-48, 0], ArrowRight: [48, 0], ArrowUp: [0, -48], ArrowDown: [0, 48] }[e.key];
    const host = step && panHost(); if (!host) return;
    e.preventDefault(); panBy(host, step[0], step[1]);
  });
  body.addEventListener("contextmenu", (e) => { if (mode === "image" && e.target.closest(".sp-img") && onImageMenu) { e.preventDefault(); e.stopPropagation(); onImageMenu(target, e); } });

  // drag the left edge to resize (width remembered)
  // v1.2.10: the press never reaches the dock's pane-drag / hold listeners, and the shared idempotent endResize()
  // restores the cursor on release, pointercancel, lost capture, window blur or Escape
  // v1.2.13: the start width and the max width (the chat pane does not change size while its drawer is dragged) are
  // read ONCE on press; pointermoves only store the latest x, and one --sp-w write lands per animation frame (no
  // forced reflow per raw event). The pending write is flushed on every way the drag can end.
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const x0 = e.clientX; const w0 = root.getBoundingClientRect().width; const max = maxWidth();
    dragScale = cssZoom(root);
    let w = Math.round(w0 / dragScale); let x = x0;
    const frame = frameCoalescer(() => { w = setWidth(w0 + (x0 - x), max); });
    beginResize(e, grip, {
      axis: "x",
      onMove: (ev) => { x = ev.clientX; frame.schedule(); },
      onEnd: () => {
        frame.flush();
        dragScale = 1;
        try { storage?.setItem?.("hmd_sp_w", String(w)); } catch { /* storage blocked */ }
        try { onUserResize?.(w); } catch { /* caller bug never breaks the drag */ }
        if (mode === "image") applyZoom();
      },
    });
  });
  grip.addEventListener("mousedown", (e) => e.stopPropagation()); // legacy mousedown listeners never see a divider press
  grip.addEventListener("dblclick", () => { setWidth(420); try { onUserResize?.(420); } catch { /* ignore */ } try { storage?.removeItem?.("hmd_sp_w"); } catch { /* storage blocked */ } });

  return {
    showImage, showThread, showCode, showMedia, showMarkdown, showInfo, close, annotateImage, resetAnnotation,
    /** v1.2.18: the raw --sp-w value ("420px") so a temporary width can be put back exactly. */
    get width() { return host.style.getPropertyValue("--sp-w").trim(); },
    /** v1.2.18: a temporary width (not remembered in storage), clamped to SP_MIN .. SP_MAX_FRAC of the chat pane. */
    setTemporaryWidth: (w) => setWidth(w / outerZoom()),
    /** v1.2.18: put back a width read from `width` (raw CSS value; not remembered in storage). */
    restoreWidth(raw) { if (raw) host.style.setProperty("--sp-w", raw); },
    /** v1.2.18: re-fit the image and re-sync the drawing canvas after the panel / chat pane changed size. */
    refit() { if (mode === "image") applyZoom(); else annotator?.syncSize(); },
    /** v2.12.1 (MNU-13): Ctrl + = / - / 0 while the mouse or the focus is on this panel: zooms its picture, never the chat. */
    zoomKey(dir) {
      if (mode !== "image") return false;
      if (annotator?.drawing) return true; // never mid-stroke
      if (dir) stepZoom(dir); else { zoom = "fit"; applyZoom(); }
      return true;
    },
    get annotating() { return Boolean(annotator); },
    get annotator() { return annotator; },
    get isOpen() { return !root.hidden; },
    get mode() { return mode; },
    get threadId() { return threadId; },
    get target() { return target; },
  };
}
