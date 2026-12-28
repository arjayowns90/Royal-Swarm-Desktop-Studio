// Mechanism: Menus & Overlays — menus, popovers, toasts and in-window chrome stay in the one host DOM
// (docs/DESIGN_RULES.md MNU-01, MNU-02, MNU-04..MNU-17).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "menus_overlays",
  mechanism: "Menus & Overlays",
  rules: [
    "menus_overlays:no-native-popup-menu",
    "menus_overlays:airspace-covers-overlays",
    "menus_overlays:toast-over-page-compact",
    "menus_overlays:solo-stage-no-header",
    "menus_overlays:browser-bar-geometry",
    "menus_overlays:no-resting-scrollbars",
    "menus_overlays:no-visible-drag-grips",
    "menus_overlays:popovers-mirror-or-inflow",
    "menus_overlays:modal-back-one-owner",
    "menus_overlays:opened-panel-view-shows",
    "menus_overlays:tooltip-contained",
    "menus_overlays:picture-wheel-zoom",
    "menus_overlays:clip-check-guard",
    "menus_overlays:names-stay-readable",
    "menus_overlays:dialog-fits-backdrop",
    "menus_overlays:click-survives-redraw",
    "menus_overlays:one-model-order",
  ],
};

/** Selectors airspace must still watch (safety net for flat menus that could not be mirrored) + every modal. */
export const AIRSPACE_MENU_SELECTORS = Object.freeze([".ctx-menu", ".menu", "[role='menu']"]);
/** MNU-07: popovers that are in-flow / clamped / relocated / mirrored — never an airspace freeze reason. */
export const NEVER_FREEZE_POPOVERS = Object.freeze([".br-find", ".br-drawer", ".br-omnibox", ".br-pop", ".br-more-pop", ".composer-menu", ".slash-pop", ".context-pop", "[role='listbox']", ".upd-card", ".ts-card", ".lens-pill"]);
/** MNU-07: Browser popovers that must stay in-flow rows / columns. */
export const IN_FLOW_BROWSER = Object.freeze([".br-find", ".br-drawer", ".br-omnibox", ".br-pop"]);
export const AIRSPACE_MODAL_SELECTORS = Object.freeze(["#modalBack", ".modal-overlay", "dialog[open]", "#lightbox"]);

const constString = (src, name) => new RegExp(`const ${name} = "([^"]*)"`).exec(src)?.[1] ?? null;

export async function run(ctx) {
  const out = [];

  const native = [];
  for (const { rel } of ctx.list({ under: "src-tauri/src", ext: ".rs" })) {
    const code = ctx.rust(rel);
    if (/\bTrackPopupMenu(?:Ex)?\b|\bCreatePopupMenu\b/.test(code)) native.push(`${rel}: native Win32 popup menu`);
    if (/\.popup_menu\w*\s*\(|\.popup\(\s*(?:window|win|app|&)/.test(code)) native.push(`${rel}: Tauri native popup menu over a WebView2`);
  }
  if (ctx.has("src-tauri/src/popup_menu.rs")) native.push("src-tauri/src/popup_menu.rs: must not exist");
  if (!/export function createContextMenu\(/.test(ctx.text("web/context_menu.js") || "")) native.push("web/context_menu.js: DOM menu engine createContextMenu() missing");
  out.push(verdict("menus_overlays:no-native-popup-menu", native));

  const air = ctx.text("web/airspace.js") || "";
  const menu = constString(air, "MENU");
  const modal = constString(air, "MODAL");
  const cover = [];
  if (menu == null || modal == null) cover.push("web/airspace.js: MENU / MODAL selector constants not found");
  else {
    for (const s of AIRSPACE_MENU_SELECTORS) if (!menu.includes(s)) cover.push(`web/airspace.js: MENU must watch ${s}`);
    for (const s of AIRSPACE_MODAL_SELECTORS) if (!modal.includes(s)) cover.push(`web/airspace.js: MODAL must watch ${s}`);
  }
  out.push(verdict("menus_overlays:airspace-covers-overlays", cover));

  const css = ctx.text("web/styles.css") || "";
  const api = ctx.text("web/api.js") || "";
  const toast = [];
  if (!/\.toast\.over-page\s*\{[^}]*bottom:\s*auto\s*!important/.test(css)) toast.push("web/styles.css: .toast.over-page must force bottom: auto !important");
  if (!/el\.style\.bottom\s*=\s*""/.test(api)) toast.push("web/api.js: toast() must clear the inline bottom when over-page");
  out.push(verdict("menus_overlays:toast-over-page-compact", toast));

  out.push(verdict("menus_overlays:solo-stage-no-header",
    /\.dock-pane\[data-stage="solo"\]\s*>\s*\.dock-head\s*\{[^}]*display:\s*none/.test(css) ? [] : ["web/styles.css: .dock-pane[data-stage=\"solo\"] > .dock-head must be display: none"]));

  const bar = [];
  if (!/\.br-edge-top[^{]*\{[^}]*height:\s*var\(--br-edge-size,\s*36px\)/.test(css)) bar.push("web/styles.css: horizontal Browser bar rows must stay 36px (var(--br-edge-size, 36px))");
  if (!ctx.text("web/browser_bar_layout.js")) bar.push("web/browser_bar_layout.js: missing");
  else {
    try {
      const m = await import(pathToFileURL(path.join(ctx.root, "web", "browser_bar_layout.js")).href);
      let s = m.pushEdgeDock([], "browser-top");
      s = m.pushEdgeDock(s, "page-top");
      s = m.pushEdgeDock(s, "browser-top"); // re-docking moves it to the top of the stack
      const first = m.popEdgeDock(s);
      const second = m.popEdgeDock(first.stack);
      if (first.item !== "browser-top" || second.item !== "page-top" || m.removeEdgeDock(s, "page-top").join() !== "browser-top") bar.push("web/browser_bar_layout.js: edge-dock stack must restore in strict LIFO order");
    } catch (e) { bar.push(`web/browser_bar_layout.js: LIFO helpers failed: ${e?.message || e}`); }
  }
  if (!/Strict LIFO/i.test(ctx.text("web/flex_dock.js") || "")) bar.push("web/flex_dock.js: docked panels must restore in strict LIFO order");
  out.push(verdict("menus_overlays:browser-bar-geometry", bar));

  // MNU-08: no bare two-axis / horizontal overflow scrolling, and no resting or hover scrollbars in the dock
  const sb = [];
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")); // comments never count
  const lineOf = (i) => plain.slice(0, i).split("\n").length;
  for (const m of plain.matchAll(/(?<![-\w])overflow\s*:\s*(?:auto|scroll)\b/g)) sb.push(`web/styles.css:${lineOf(m.index)}: bare "overflow: auto|scroll" (use overflow-y: auto; overflow-x: hidden)`);
  for (const m of plain.matchAll(/(?<![-\w])overflow-x\s*:\s*(?:auto|scroll)\b/g)) sb.push(`web/styles.css:${lineOf(m.index)}: horizontal "overflow-x: auto|scroll" paints a horizontal scrollbar`);
  if (/:not\(:hover\)[^{]*\{[^}]*scrollbar-width:\s*none/.test(plain)) sb.push("web/styles.css: scrollbar-width: none must not depend on :not(:hover) (scrollbars may never appear on hover)");
  const hidden = new Set();
  for (const m of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/scrollbar-width:\s*none/.test(m[2])) for (const s of m[1].split(",")) hidden.add(s.trim().replace(/\s+/g, " "));
  }
  for (const sel of [".dock-body.scroll", ".dpanel[data-panel=\"bees\"] .bz-sec", ".sp-body"]) {
    if (!hidden.has(sel)) sb.push(`web/styles.css: ${sel} must set scrollbar-width: none`);
  }
  const sp = ctx.text("web/side_preview.js") || "";
  if (!/function panHost\(/.test(sp) || !/function panBy\(/.test(sp) || !/addEventListener\("pointermove"/.test(sp)) sb.push("web/side_preview.js: zoomed images must pan via panHost() / panBy() drag (no scrollbar)");
  out.push(verdict("menus_overlays:no-resting-scrollbars", sb));

  // MNU-09: no visible ⋮⋮ grips on the five drag strips; their empty space drags them instead
  const grips = [];
  const GRIP_FILES = ["web/browser_panel.js", "web/browser_strip.js", "web/flex_dock.js", "web/quick_launch.js", "web/index.html", "web/hold_move.js", "web/styles.css"];
  for (const rel of GRIP_FILES) {
    const t = ctx.text(rel) || "";
    const m = /\b(?:br-strip-grip|dock-box-grip|ql-grip|cmd-grip)\b/.exec(t);
    if (m) grips.push(`${rel}: removed drag grip class "${m[0]}" is back`);
    if (/>\s*⋮⋮\s*<|textContent\s*=\s*["'`]⋮⋮/.test(t)) grips.push(`${rel}: renders a visible ⋮⋮ grip`);
  }
  const fd = ctx.text("web/flex_dock.js") || "";
  if (!/closest\("\[data-drag-space\]"\)/.test(fd) || !/head\.dataset\.dragSpace\s*=/.test(fd)) grips.push("web/flex_dock.js: [data-drag-space] strips (Commands row, fixed-height box heads) must start a panel drag from empty space");
  if (!/id="cmdDock"[^>]*data-drag-space="commands"/.test(ctx.text("web/index.html") || "")) grips.push("web/index.html: #cmdDock must carry data-drag-space=\"commands\"");
  if (!/function wireStripDockDrag\(/.test(ctx.text("web/browser_panel.js") || "")) grips.push("web/browser_panel.js: Tabs / Address strips must drag from empty space (wireStripDockDrag)");
  if (!/bar\.addEventListener\("pointerdown"/.test(ctx.text("web/quick_launch.js") || "")) grips.push("web/quick_launch.js: the Quick Launch bar must drag from its empty space");
  out.push(verdict("menus_overlays:no-visible-drag-grips", grips));

  // MNU-07: popovers mirror, clamp or stay in-flow — never dodge sideways, never freeze a playing Browser video
  const pop = [];
  const app = ctx.text("web/app.js") || "";
  if (/dodgeTopMenuFromBrowser/.test(app)) pop.push("web/app.js: dodgeTopMenuFromBrowser is back (top menus must mirror, not dodge)");
  if (/clampAvoidRect/.test(ctx.text("web/context_menu.js") || "")) pop.push("web/context_menu.js: dead clampAvoidRect is back");
  if (!/function mirrorTopMenu\(/.test(app) || !/ctxMenu\.open\(items/.test(app)) pop.push("web/app.js: top-bar menus over a live page must open through mirrorTopMenu() -> ctxMenu.open()");
  if ((app.match(/(?<!function )mirrorTopMenu\(m,/g) || []).length < 2) pop.push("web/app.js: both the Project and Layout menus must go through mirrorTopMenu()");
  const freezeLists = [menu || ""];
  for (const m of air.matchAll(/const (?:NOTICE|MENU\w*) = "([^"]*)"/g)) freezeLists.push(m[1]);
  for (const list of freezeLists) for (const s of NEVER_FREEZE_POPOVERS) if (list.includes(s)) pop.push(`web/airspace.js: ${s} must not be a freeze reason (it is in-flow, clamped, relocated or mirrored)`);
  const plainCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const s of IN_FLOW_BROWSER) {
    const rule = new RegExp(`(?:^|\\n)\\${s} \\{([^}]*)\\}`).exec(plainCss)?.[1];
    if (rule == null) { pop.push(`web/styles.css: base ${s} { … } rule missing`); continue; }
    if (/position:\s*(?:absolute|fixed)/.test(rule)) pop.push(`web/styles.css: ${s} must stay in-flow (no position: absolute|fixed)`);
    if (!/transition:\s*none/.test(rule)) pop.push(`web/styles.css: ${s} must set transition: none (GPU-10)`);
  }
  const bp = ctx.text("web/browser_panel.js") || "";
  const at = (s) => bp.indexOf(s);
  const center = at('<div class="br-center">'); const stageAt = at('<div class="br-stage"'); const rightSplit = at('data-br-edge-split="right"');
  for (const s of ["br-omnibox", "br-find", "br-pop"]) {
    const i = at(`<div class="${s}"`);
    if (!(center >= 0 && i > center && i < stageAt)) pop.push(`web/browser_panel.js: .${s} must be an in-flow row inside .br-center above the stage`);
  }
  const drawerAt = at('<div class="br-drawer"');
  if (!(drawerAt > stageAt && drawerAt < rightSplit)) pop.push("web/browser_panel.js: .br-drawer must be an in-flow column of .br-mid beside the stage");
  if (!/export function availableRoomAbove\(/.test(ctx.text("web/popover_room.js") || "") || !/watchPopoverRoom\(/.test(app)) pop.push("web/popover_room.js: composer / slash / context popovers must clamp inside the Chat pane (watchPopoverRoom)");
  for (const s of [".slash-pop {", ".composer-menu {", ".context-pop {"]) {
    const i = plainCss.indexOf(`\n${s}`);
    if (i < 0 || !/var\(--pop-room/.test(plainCss.slice(i, plainCss.indexOf("}", i)))) pop.push(`web/styles.css: ${s.slice(0, -2)} max-height must fold in var(--pop-room)`);
  }
  // v2.12.0: the shared column rule (width: 100%) must not push the offset-placed popovers out of the pane
  const column = plainCss.indexOf(".composer-wrap > :not(.composer-menu) {"); const fit = plainCss.indexOf(".composer-wrap > :is(.slash-pop, .context-pop) { left: 0; right: 0; width: calc(100% - 24px); }");
  if (column < 0 || fit < column) pop.push("web/styles.css: .slash-pop and .context-pop must stay narrower than the Chat pane, after the shared column rule");
  if (!/createTopNoticeDock\(/.test(app) || !/id="tbNotices"/.test(ctx.text("web/index.html") || "")) pop.push("web/top_notices.js: the update card / lens pill must move into #tbNotices while the Browser is visible");
  if (!/routeWheel:/.test(app) || !/nativeLensStep\(/.test(bp)) pop.push("web/app.js: Left Alt+Wheel over the Browser must drive native browser_native_lens_zoom (no 'lens' freeze)");
  out.push(verdict("menus_overlays:popovers-mirror-or-inflow", pop));

  // MNU-10 (v2.6.1): one owner of #modalBack at a time; bar handlers only take clicks from inside their bar
  const own = [];
  const setJs = ctx.text("web/settings_modal.js") || ""; const setup = ctx.text("web/studio_setup.js") || ""; const hive = ctx.text("web/studio_hive_view.js") || "";
  if (!/else dismissActiveModal\(\);/.test(app)) own.push("web/app.js: modal() must end the dialog it replaces (dismissActiveModal)");
  if (!/dismissOpen: \(\) => dismissActiveModal\(\)/.test(app) || !/^\s+dismissOpen\(\);/m.test(ctx.text("web/chat_import_modal.js") || "")) own.push("web/app.js: Import chats must end the open dialog before it takes #modalBack");
  if (!/dismissHosted: \(\) => dismissHostedModal\(\)/.test(app) || (setJs.match(/^\s+dismissHosted\(\);/gm) || []).length < 2) own.push("web/settings_modal.js: Settings must call dismissHosted() when it opens and closes");
  if (!/session\.live\(\)/.test(setup) || !/live: \(\) => el\.isConnected && !back\.hidden/.test(setup)) own.push("web/studio_setup.js: a stale session (element gone) must never be reused");
  const wizard = ctx.text("web/project_wizard.js") || "";
  if (!/session\.live\(\)/.test(wizard) || !/live: \(\) => el\.isConnected && !back\.hidden/.test(wizard) || !/= modal\(`<div class="modal pw"/.test(wizard) || !/onDismiss: \(\) => end\(\)/.test(wizard)) own.push("web/project_wizard.js: open through modal(), end the session on dismiss and never reuse a stale one");
  for (const [rel, src] of [["web/studio_setup.js", setup], ["web/project_wizard.js", wizard]]) if (!/if \(e\.key !== "Escape" \|\| e\.defaultPrevented \|\| overlayAbove\(el\) \|\| !el\.isConnected\) return;/.test(src)) own.push(`${rel}: Escape may only give way to a dialog above its own one (overlayAbove), or opened over Settings it drops unsaved input`);
  if (!/return el && bar\.contains\(el\) \? el : null/.test(hive)) own.push("web/studio_hive_view.js: the bar's click handler must ignore closest() matches outside the bar");
  for (const { rel } of ctx.list({ under: "web", ext: ".js" })) if (!["web/app.js", "web/settings_modal.js", "web/chat_import_modal.js"].includes(rel) && /(?:getElementById\("modalBack"\)|\$\("#modalBack"\))\.innerHTML\s*=/.test(ctx.text(rel) || "")) own.push(`${rel}: open dialogs through modal(), never by writing #modalBack`);
  if (/getElementById|["'`]#?modalBack/.test(ctx.text("web/methods_upgrade.js") || "") || !/openAuditUpgradeModal\?\.\(\{[^\n]*\bmodal, api,/.test(setup)) own.push("web/methods_upgrade.js: opens above Studio Setup through modal(html, { overlay: true }), never in #modalBack");
  out.push(verdict("menus_overlays:modal-back-one-owner", own));

  // MNU-11 (v2.6.1): an opened Ledger always shows
  const led = []; const bridge = ctx.text("web/v2_ui_bridge.js") || "";
  if (!/host\.hidden = !st\.open;/.test(bridge)) led.push("web/v2_ui_bridge.js: the Ledger host may only be hidden while it is closed");
  if (!/o\.onToggle\?\.\(st\.open\)/.test(bridge) || !/dockDensity\?\.refresh\("charts"\)/.test(app)) led.push("web/app.js: opening / closing the Ledger must re-pick the density (onToggle -> dockDensity.refresh)");
  if (!/dataset\.ledgerOpen\)[^\n]*return \["normal", "compact"\]/.test(app)) led.push("web/app.js: no ultrathin LIVE USAGE while the Ledger is open");
  if (!/\[data-ledger-open="1"\]\) \{ overflow-x: hidden !important; overflow-y: auto !important; \}/.test(plainCss) || !/\[data-ledger-open="1"\] :is\(\.u-exp, \.u-min\) \{ display: none !important; \}/.test(plainCss)) led.push("web/styles.css: an open Ledger must replace the bars and scroll in the pane body");
  if (!/\[data-density\]\[data-dd-scroll\]\) \{ overflow-x: hidden !important; overflow-y: auto !important; \}/.test(plainCss)) led.push("web/styles.css: data-dd-scroll (nothing fits) must let the pane body scroll up / down");
  out.push(verdict("menus_overlays:opened-panel-view-shows", led));

  // MNU-12 (v2.10.3): tooltip text stays in its box, the box stays in the window
  const tt = [];
  for (const s of [".tooltip {", ".u-tip {"]) {
    const i = plainCss.indexOf(`\n${s}`); const rule = i < 0 ? "" : plainCss.slice(i, plainCss.indexOf("}", i));
    for (const want of [/[^-]width:\s*max-content/, /max-width:/, /overflow-wrap:\s*anywhere/]) if (!want.test(rule)) tt.push(`web/styles.css: ${s.slice(0, -2)} must match ${want}`);
    if (!/overflow:\s*hidden/.test(rule)) tt.push(`web/styles.css: ${s.slice(0, -2)} must cut text that is taller than its room`);
  }
  if (!/\n\.tooltip\.tip-pill \{[^}]*max-width: min\(240px, calc\(100vw - 16px\)\);/.test(plainCss)) tt.push("web/styles.css: the slim tooltip must never be wider than the window");
  const showAt = app.indexOf("const show = (el) => {"); const show = showAt < 0 ? "" : app.slice(showAt, app.indexOf('document.addEventListener("pointerover"', showAt));
  const limit = show.indexOf("tip.style.maxHeight = `"); const measured = show.indexOf("const tr = tip.getBoundingClientRect()");
  if (!(limit > 0 && measured > limit)) tt.push("web/app.js: the tooltip must be measured after its height limit is set");
  if (!/x = Math\.max\(0, Math\.min\(window\.innerWidth - tr\.width, x\)\);/.test(show) || !/y = Math\.max\(minTop, Math\.min\(window\.innerHeight - tr\.height, y\)\);/.test(show)) tt.push("web/app.js: the tooltip must be clamped on all four sides last");
  if (!/room >= 24 \* z \? room : Math\.max\(24 \* z, window\.innerHeight - 16 \* z\)/.test(show)) tt.push("web/app.js: a tooltip of a very tall control must be cut at the window's height");
  const { placeTipY } = await import(pathToFileURL(path.join(ctx.root, "web/usage_chart.js")).href);
  for (const [top, tipH, hi] of [[60, 40, 200], [4, 40, 200], [30, 90, 100], [10, 400, 50], [0, 60, 12]]) { const p = placeTipY({ top, bottom: top + 14, tipH, hi }); if (p.top < 0 || p.top + (p.maxH || tipH) > hi + 1) tt.push(`web/usage_chart.js: placeTipY() leaves the pane for ${JSON.stringify({ top, tipH, hi })}`); }
  const usage = stripJsComments(ctx.text("web/usage_chart.js") || "");
  if (!/const spot = placeTipY\(\{/.test(usage) || !/if \(spot\.maxH\) tip\.style\.maxHeight = /.test(usage)) tt.push("web/usage_chart.js: the Live Usage tooltip must be placed and cut by placeTipY()");
  out.push(verdict("menus_overlays:tooltip-contained", tt));

  // MNU-13 (v2.12.1): a plain wheel over a large picture zooms that picture, and no wheel over it ever reaches the chat zoom
  const pz = [];
  const iz = stripJsComments(ctx.text("web/image_zoom.js") || "");
  const side = stripJsComments(ctx.text("web/side_preview.js") || "");
  const izWheel = (/on\(box, "wheel", \(e\) => \{([\s\S]*?)\n  \}, \{ passive: false \}\);/.exec(iz) || [])[1] || "";
  if (!/^\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);/.test(izWheel) || /ctrlKey/.test(izWheel)) pz.push("web/image_zoom.js: the wheel handler must first cancel and stop every wheel event, with or without Ctrl");
  if (/will-change|willChange|backdropFilter|window\.open|showPopover/.test(iz)) pz.push("web/image_zoom.js: zoom is one CSS transform in the page (no layer hints, no extra surface)");
  for (const [rel, n] of [["web/app.js", 1], ["web/project_wizard.js", 1], ["web/sketchpad.js", 2]]) if ((stripJsComments(ctx.text(rel) || "").match(/createImageZoom\(\{/g) || []).length < n) pz.push(`${rel}: ${n === 1 ? "its large picture" : "both drawing boards"} must use createImageZoom()`);
  const spWheel = (/root\.addEventListener\("wheel", \(e\) => \{([\s\S]*?)\n  \}, \{ passive: false \}\);/.exec(side) || [])[1] || "";
  if (!/if \(!onPicture && !e\.ctrlKey\) return;\s*e\.preventDefault\(\); e\.stopPropagation\(\);/.test(spWheel) || !/wheelZoom\(e\)/.test(spWheel)) pz.push("web/side_preview.js: the whole panel must stop Ctrl + wheel, and the wheel over the picture must zoom it");
  if (/Ctrl \+ wheel\)/.test(side)) pz.push("web/side_preview.js: the zoom tooltips say (mouse wheel)");
  if (!/el\.style\.setProperty\("--pane-zoom"/.test(app) || !/\.side-preview \{ zoom: calc\(1 \/ var\(--pane-zoom, 1\)\); \}/.test(plainCss)) pz.push("web/app.js + web/styles.css: the chat zoom must be cancelled on the Side Preview (--pane-zoom)");
  if (/margin-right: var\(--sp-w\)/.test(plainCss)) pz.push("web/styles.css: the room beside the Side Preview must be calc(var(--sp-w) / var(--pane-zoom, 1))");
  if (!/case "nav\.zoomIn": return zoomByKey\(1\);/.test(app) || !/const view = topImageViewer\(\);\s*if \(view\) \{ view\.step\(dir\); return true; \}/.test(app)) pz.push("web/app.js: keyboard zoom must go to an open picture before the pane under the mouse");
  if (!/if \(drag \|\| stroke !== null \|\| \(drawing && e\.buttons & 1\)\) return;/.test(izWheel) || !/if \(!drawing && !canPan\(\)\) return;\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);\s*if \(!canPan\(\)\) return;/.test(iz)) pz.push("web/image_zoom.js: no zoom in the middle of a stroke, and Space + drag or the middle button at Fit never reaches the drawing board");
  if (!/if \(pan && annotator\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); \}\s*if \(!host\) return;/.test(side)) pz.push("web/side_preview.js: Space + drag at Fit must never reach the annotator");
  if ((stripJsComments(ctx.text("web/sketchpad.js") || "").match(/if \(e\.button !== 0 \|\| pointer !== null\) return;/g) || []).length !== 2) pz.push("web/sketchpad.js: only the left button draws, on both boards");
  if (!/!MODAL_KEYS\.has\(id\) && !\(id\.startsWith\("nav\.zoom"\) && topImageViewer\(\)\)\) return;/.test(app)) pz.push("web/app.js: the zoom keys must reach a picture that is open inside a dialog");
  if (!/addEventListener\("focusin", \(e\) => \{ byKeyboard = e\.target\.matches\(":focus-visible"\)/.test(ctx.text("web/image_zoom.js") || "")) pz.push("web/image_zoom.js: trackSpace() must let Space pan after a colour or tool was clicked with the mouse");
  if (!/dialog\.showModal\(\);\s*try \{ canvas\.focus\(/.test(ctx.text("web/sketchpad.js") || "")) pz.push("web/sketchpad.js: the pop-up must open with its canvas focused (else Space presses Close)");
  out.push(verdict("menus_overlays:picture-wheel-zoom", pz));

  // MNU-14 (v2.15.0): the clip check itself is checked: it must see a planted 12 px clip and stay quiet on a clean page
  const cc = [];
  const CLIP = "server/clip_check.mjs"; const clipSrc = ctx.text(CLIP) || "";
  try {
    const C = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(clipSrc)}`);
    if (C.CLIP_TOLERANCE_PX !== 1) cc.push(`${CLIP}: more than 1 px is a finding`);
    const v = C.CLIP_VIEWS; if (!v.some((x) => x.zoom === 1 && x.width >= 1280) || !v.some((x) => x.zoom === 1.3) || !v.some((x) => x.width <= 900)) cc.push(`${CLIP}: a page is measured at 100% zoom, 130% zoom and in a narrow window`);
    const page = (over, mode = "cut") => ({ items: ["control", "text", "panel"].map((kind) => ({ kind, label: "Save", selector: "#save", rect: { l: 0, t: 0, r: 100 + over, b: 20 }, boxes: [{ by: "#box", x: mode, y: null, l: 0, t: 0, r: 100, b: 20 }] })) });
    const all = (m) => Object.fromEntries(v.map((x) => [x.id, m]));
    const bad = C.clipReport(all(page(12)));
    if (bad.ok || bad.clips.length !== v.length * 3 || !bad.clips.every((c) => c.px === 12)) cc.push(`${CLIP}: a control, text or panel that is cut off by 12 px must fail in every view`);
    if (!C.clipReport(all(page(1))).ok || !C.clipReport(all(page(12, "scroll"))).ok) cc.push(`${CLIP}: 1 px of rounding and what can be scrolled to are fine`);
    if (C.clipReport({ 100: page(0) }).ok) cc.push(`${CLIP}: a view that was not measured is never "fine"`);
  } catch (e) { cc.push(`${CLIP}: cannot be run (${e?.message || e})`); }
  if (/\bimport\b[^(]*from|--headless|child_process/.test(stripJsComments(clipSrc))) cc.push(`${CLIP}: stays pure and starts nothing (BRW-03)`);
  if (!/clipReport\(measured, \{ views \}\)/.test(ctx.text("scripts/clip_check.mjs") || "") || !/for \(const c of findClips\(l\.measured\)\) raw\.push\(/.test(ctx.text("server/live_test.mjs") || "")) cc.push("scripts/clip_check.mjs + server/live_test.mjs: both must use the one geometry of server/clip_check.mjs");
  out.push(verdict("menus_overlays:clip-check-guard", cc));

  // MNU-15 (v2.17.0): nothing in the top bar lies on a tab, a slash command is never cut, and a seat's warning has its own row
  const nm = []; const sheet = ctx.text("web/styles.css") || "";
  if (!/\n\.topbar \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto minmax\(max-content, 1fr\)/.test(sheet)) nm.push("web/styles.css: the right side of the top bar is at least as wide as its buttons");
  if (!/\.topbar\[data-narrow\] \.tab, \.topbar\[data-narrow\] \.ico \{ flex: 0 1 30px; min-width: 22px;/.test(sheet) || !(Number(/TOPBAR_SHAPE = Object\.freeze\(\{ narrow: (\d+)/.exec(ctx.text("web/flex_dock.js") || "")?.[1]) >= 1200)) nm.push("the top bar shows icons below 1200 px, and they get narrower together");
  if (!/\.slash-item \.cmd \{[^}]*overflow: visible;[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/.test(sheet)) nm.push("web/styles.css: a slash command wraps, it is never cut");
  if (!/\.cn-why \{ grid-column: 2 \/ -1;/.test(sheet) || !/<\/button>\$\{m\?\.reason \? `<small class="cn-why"/.test(ctx.text("web/council_settings.js") || "")) nm.push("web/council_settings.js: why a seat cannot sit stands on its own row, outside of the model button");
  out.push(verdict("menus_overlays:names-stay-readable", nm));

  // MNU-16 (v1.1.0): percent of the backdrop follows a CSS zoom, vw and vh do not
  const dlg = []; const CAP = "calc(100% - 24px)"; const flat = plainCss.replace(/\s+/g, " ");
  if (!/\.modal-back \{[^}]*grid-template: minmax\(0, 1fr\) \/ minmax\(0, 1fr\);/.test(flat)) dlg.push("web/styles.css: .modal-back needs one cell of its own size, else a percent height follows the dialog");
  const box = /(?:^|\} )\.modal \{([^}]*)\}/.exec(flat)?.[1] || "";
  if (!box.includes(`max-width: min(1040px, ${CAP});`) || !box.includes(`max-height: ${CAP};`)) dlg.push(`web/styles.css: .modal is capped at ${CAP} of its backdrop in both directions`);
  for (const m of flat.matchAll(/(?:^|[}{] )([^{}]*(?:\.modal|-dialog)(?![\w-])[^{} ]*) \{([^}]*)\}/g)) if (/max-(?:width|height):/.test(m[2]) && [...m[2].matchAll(/max-(?:width|height): ([^;]*)/g)].some((x) => !x[1].includes(CAP))) dlg.push(`web/styles.css: ${m[1].trim()} has a size limit without ${CAP}`);
  if (!/\.modal\.small \{[^}]*overflow-y: auto; overflow-x: hidden;/.test(flat)) dlg.push("web/styles.css: a small dialog with much text scrolls instead of being cut off");
  out.push(verdict("menus_overlays:dialog-fits-backdrop", dlg));

  // MNU-17 (v1.1.1): a redraw between mouse down and mouse up swallowed the click
  const press = []; const appJs = stripJsComments(ctx.text("web/app.js") || ""); const draws = /function renderChat\(force = false\) \{\s*([^\n]*)/.exec(appJs)?.[1] || "";
  if (!/^if \(!force && chatRendered\.threadId === S\.threadId && chatPress\.defer\(\(\) => renderChat\(\)\)\) return;/.test(draws) || !/const chatPress = createPressGuard\(\$\("#chatList"\)/.test(appJs)) press.push("web/app.js: renderChat() must ask chatPress.defer() first, so a pressed button is never replaced before its click");
  try {
    const { createPressGuard } = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(ctx.text("web/press_guard.js") || "")}`);
    const on = {}; const target = (hit) => ({ button: 0, target: { closest: () => hit } }); const said = [];
    const hears = {}; const g = createPressGuard({ addEventListener: (k, fn) => { on[k] = fn; } }, { maxMs: 20, win: { addEventListener: (k, fn, o) => { on[k] = fn; hears[k] = o === true || o?.capture === true; } } });
    if (hears.blur !== false) press.push("web/press_guard.js: only the window's own blur ends a press; with capture the chat box losing the focus does too, before the mouse is up");
    if (g.defer(() => {})) press.push("web/press_guard.js: nothing is pressed, but a redraw waits");
    on.pointerdown(target(null)); if (g.defer(() => {})) press.push("web/press_guard.js: marking text must not hold the chat back");
    on.pointerdown(target({})); if (!g.defer(() => said.push("click"))) press.push("web/press_guard.js: a redraw must wait while a control is pressed");
    on.pointerup({}); if (said.length) press.push("web/press_guard.js: the redraw must come after the click"); await new Promise((r) => setTimeout(r, 5)); if (said.join() !== "click" || g.defer(() => {})) press.push("web/press_guard.js: the redraw must follow right after the click");
    on.pointerdown(target({})); g.defer(() => said.push("late")); await new Promise((r) => setTimeout(r, 60)); if (said[1] !== "late") press.push("web/press_guard.js: a press that never ends must not stop the chat");
  } catch (e) { press.push(`web/press_guard.js: ${e?.message || e}`); }
  if (!/pressed = false; flush\(\); \} \}, t !== "blur"\);/.test(ctx.text("web/media_studio.js") || "")) press.push("web/media_studio.js: a press must not end because a field lost the focus");
  out.push(verdict("menus_overlays:click-survives-redraw", press));
  // MNU-18 (v1.1.4)
  const order = []; const modelApp = stripJsComments(ctx.text("web/app.js") || "");
  if (!/const ranks = visibleRanks\(all\);/.test(modelApp) || !/const n = ranks\.get\(p\.id\);/.test(modelApp) || !/data-tip="\$\{esc\(RANK_TIP\)\}">#\$\{n\}/.test(modelApp)) order.push("web/app.js: the number on a model card is its place among the visible cards, with a tooltip that explains it");
  if (!/\.filter\(isVisibleModel\)\.map\(\(p, i\) => \[p\.id, i \+ 1\]\)/.test(ctx.text("web/model_login.js") || "") || !/isVisibleModel = \(p\) => Boolean\(p\) && \(p\.available \|\| p\.usage\?\.weeklyPct != null\) && !p\.needsApiKey && !p\.needsSignIn;/.test(ctx.text("web/model_login.js") || "") || !/const shown = list\.filter\(isVisibleModel\);/.test(ctx.text("web/model_drag.js") || "") || !/all\.filter\(isVisibleModel\)/.test(modelApp) || /weeklyPct != null\) && !p\.needsApiKey/.test(modelApp + (ctx.text("web/model_drag.js") || ""))) order.push("web/model_login.js: a hidden or signed-out seat takes no number, and the same rule decides which cards are shown");
  if (!/else if \(notInstalled\.length \+ needsApiKey\.length > 0\)/.test(modelApp)) order.push("web/app.js: seats that are only signed out must not bring up a \"+0 not installed\" line");
  out.push(verdict("menus_overlays:one-model-order", order));
  return out;
}
