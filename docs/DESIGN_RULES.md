# Royal-Swarm Desktop Studio — Design Rules (living source of truth)

This document is the **non-negotiable engineering law** for Royal-Swarm Desktop Studio. It is organized by reusable **mechanism**,
not by release. Read the mechanism sections that match the files you touch BEFORE changing any window, WebView2,
Win32, layout, CSS, Browser, background command, audio, startup/update, settings or worker code.

**How the rules are enforced**

- Every rule below is machine-parsed (`server/design_rules.mjs`) and handed to coding bees automatically when their
  files or task match its `Applies-To`.
- Every non-`MANUAL` rule names a guard check (`<guard-file-stem>:<check-id>`) implemented in `tests/guards/`.
  Run them all in under 2 s with `node scripts/run_guards.mjs` (non-zero exit on any failure).
- `tests/guards/doc_sync.guard.mjs` fails when a rule has no registered guard, a guard check is not documented here,
  or more than **5** rules are `MANUAL`.
- Fixing a reusable bug? Add or extend the rule here AND its guard in `tests/guards/`. One-off fixes state
  `NO_NEW_GUARD_REASON: <why>` in the final report instead.

**Rule format (shared contract — keep it exact):** `## Mechanism: <Name>` sections; each rule is a
`### <RULE-ID>: <Short Title>` heading followed by `- Applies-To:`, `- Guard:`, `- Rule:` and the optional
`- Safe-Wrapper:` and `- Exceptions:` lines (WRK-23 and every MTH rule must have `- Exceptions:`).

---

## Mechanism: Windows & GPU

The core law: **one unified GPU compositor — zero competing surfaces.** Every monitor-wide glitch band, flicker and
black screen on Windows 10 + DirectComposition / Multi-Plane Overlay (MPO) came from asking Windows and the GPU to
draw, stack, clip, shadow, focus-switch or promote two or more competing surfaces on top of a live hardware-accelerated
WebView2. Leaving old fixed code untouched does NOT protect you if a new feature adds a competing surface through a
different API.

### GPU-00: Pre-build gate for every new surface
- Applies-To: src-tauri/**, web/**
- Guard: MANUAL
- Rule: Before adding ANY window, popup, menu, overlay, tooltip, animation, gesture or browser hook, answer: (1) does it draw inside the single host compositor, or stack a separate HWND, shadow, clipped region or overlay plane over a live GPU WebView2? (2) does it bounce focus/activation or churn compositor layers while WebView2 paints? (3) does every WebView2 surface keep one identical GPU configuration? If any answer adds a competing surface, STOP and unify it into the single pipeline, or tell the user the platform limit up front.

### GPU-01: No popup or shadowed overlay windows over WebView2
- Applies-To: src-tauri/**
- Guard: gpu_surface:no-popup-hwnd
- Rule: Never create separate Win32 popup/overlay HWNDs (`WS_POPUP`, `CS_DROPSHADOW`, a `popup_menu.rs`, `WS_EX_TOOLWINDOW` menus, `SetForegroundWindow` focus bounces) over a live DirectComposition WebView2; all menus and popovers stay in the host DOM, coordinated by `web/airspace.js`.

### GPU-02: No window regions on GPU hosts
- Applies-To: src-tauri/**
- Guard: gpu_surface:no-window-region
- Rule: Never call `SetWindowRgn` on any GPU-accelerated WebView2 host or child window; clip with layout, not OS regions.

### GPU-03: No non-client message overrides on frameless windows
- Applies-To: src-tauri/**
- Guard: gpu_surface:no-nc-override
- Rule: Never override `WM_NCACTIVATE` (e.g. `LPARAM(-1)`) or `WM_NCPAINT` on frameless WebView2 windows; DWM owns non-client painting and activation.

### GPU-04: One identical WebView2 argument set
- Applies-To: src-tauri/**, src-tauri/tauri.conf.json
- Guard: gpu_args:identical-browser-args
- Rule: Every WebView2 surface (`splash`, `main`, `reveal`, `popout-*`, `browser-tab-*`, `browser-popup-*`, native Browser profiles) uses the same `webview_args()`/`additionalBrowserArgs` so Chromium never splits GPU state (`0x8007139F`); the defaults stay `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`.
- Safe-Wrapper: `.additional_browser_args(webview_args())` on every `WebviewWindowBuilder` / `WebviewBuilder`

### GPU-05: Permanent GPU windows stay opaque
- Applies-To: src-tauri/**, src-tauri/tauri.conf.json
- Guard: gpu_surface:opaque-permanent-windows
- Rule: Never set `transparent: true` on permanent GPU WebView2 windows (`main`, `popout-*`, Browser tabs); only the short-lived `splash` and `reveal` transition windows may be transparent, and `reveal` closes right after handoff.

### GPU-06: Child webviews stay clipped
- Applies-To: src-tauri/src/lib.rs, src-tauri/src/native_browser.rs
- Guard: gpu_surface:clip-styles-enforced
- Rule: Keep `WS_CLIPSIBLINGS | WS_CLIPCHILDREN` enforced on `WRY_WEBVIEW` HWNDs so sibling child webviews never overlap unclipped.

### GPU-07: Resource filters stay narrowly scoped
- Applies-To: src-tauri/**
- Guard: gpu_surface:no-global-resource-filter
- Rule: `WebResourceRequested` filters are only the loopback `hmd_port` origin patterns plus the capped scoped ad-block tracker-host patterns (`https://<host>/*`, `https://*.<host>/*`, see GPU-12); never a global `*` filter (plain `w!("*")` or any `HSTRING::from("*")` form), never `*://*`, `http://*/*` or `https://*/*`.

### GPU-12: Ad-block filters stay strictly scoped, capped, and non-blocking
- Applies-To: src-tauri/src/native_browser.rs, server/adblock_rules.mjs, server/v2_routes.mjs, web/browser_panel.js, web/v2_options_panel.js
- Guard: gpu_surface:adblock-filters-scoped
- Rule: The Ad & Tracker Blocker registers at most `ADBLOCK_MAX_SCOPED_PATTERNS` (250) WebView2 filters, built in Rust by `scoped_adblock_patterns()` as only `https://<host>/*` + `https://*.<host>/*` for validated, non-loopback hosts (`server/adblock_rules.mjs` mirrors the same cap); domains past the cap go through per-tab CDP `Network.setBlockedURLs` (re-pushed on navigation and cleared on allowlisted / loopback pages). Inside the `WebResourceRequested` handler the check is in-memory only — an atomic `enabled` flag, a non-blocking `try_read()` and the pure `adblock_decision()` (no `.lock()`, IPC, HTTP, CDP or `emit`) — and never blocks top-level documents, loopback or allowlisted sites; the page address and the WebView2 environment are kept from `SourceChanged` / tab creation, so a request costs no extra COM round trip (`Source()`, `Environment()`) — they are looked up again per request only when that `SourceChanged` registration or environment lookup failed; blocked ad requests get an empty 204 (`ADBLOCK_BLOCKED_STATUS`, not an error that ad scripts retry on) while Royal-Swarm's own loopback server stays a hard 403, and an atomic counter, raised only after `SetResponse` succeeded, is read by `browser_native_adblock_stats`. Cosmetic `##selector` rules are strictly validated (no braces, `@import`, `url(` / `expression(`) and live in one `<style id="hmd-adblock-cosmetic">` that is removed at once when disabled or the site is allowlisted.
- Safe-Wrapper: `scoped_adblock_patterns()` + `adblock_decision()` in `src-tauri/src/native_browser.rs`

### GPU-08: No synthetic pinch gestures
- Applies-To: src-tauri/**, web/**, server/**
- Guard: gpu_surface:no-synthetic-pinch
- Rule: Never dispatch `Input.synthesizePinchGesture` from wheel events; use deterministic `Emulation.setPageScaleFactor` or in-app CSS `transform` (`web/lens_zoom.js`).

### GPU-09: No compositor layer churn on hover
- Applies-To: web/**/*.css, web/styles.css
- Guard: gpu_css:no-hover-layer-churn
- Rule: No `:hover` rule may toggle `backdrop-filter` or `will-change` (or otherwise create/destroy composited layers) on top-bar icons, dividers or any control. No idle layers either (GPU-13): `will-change` only on what moves right now, blur filters only while the blur is above 0.

### GPU-10: Video stays smooth while chrome moves
- Applies-To: web/styles.css, web/auto_hide.js, web/flex_dock.js
- Guard: gpu_css:browser-chrome-in-flow
- Rule: Auto-hide bars and divider drags resize in-flow with `transition: none` while the Browser is visible; never hide the WebView2 or freeze its video during layout chrome motion.

### GPU-13: Decorations stand still while another window is in front
- Applies-To: web/window_away.js, web/honeycomb_head.js, web/bg_slideshow.js, web/seasons.js, web/customizer.js
- Guard: gpu_css:quiet-when-unfocused
- Rule: Alt-Tab makes Windows switch between two GPU drawn windows. A page that keeps sending frames, or keeps idle layers, during that switch can leave a stripe of old picture on screen. So every decoration that draws on its own (3D head, slideshow, seasons) asks `watchAway()` and stops inside the `blur` event, keeps its last picture, and draws one fresh picture on `focus` before it goes on; it stays stopped while the page is hidden. A canvas that has to be cleared meanwhile (new size, restored context) is redrawn once, never left blank. No layer exists without a visible effect: `backdrop-filter: blur(var(--panel-blur))` only under `body.panel-blur` (set when the blur is above 0), a picture filter only while there is a blur, never a `backdrop-filter` in the chat title over the live 3D head, and `will-change` only on things that move right now.
- Safe-Wrapper: `watchAway({ win, doc, onChange })` in `web/window_away.js`

### GPU-11: GPU bans stay documented for agents
- Applies-To: docs/DESIGN_RULES.md, AGENTS.md
- Guard: gpu_docs:bans-documented
- Rule: This document and `AGENTS.md` both name the banned APIs (`WS_POPUP`, `CS_DROPSHADOW`, `SetWindowRgn`, `WM_NCACTIVATE`, `WM_NCPAINT`, `Input.synthesizePinchGesture`, `webview_args()`) and `AGENTS.md` points agents at `node scripts/run_guards.mjs`.

---

## Mechanism: Menus & Overlays

Menus, popovers, tooltips, toasts and in-window chrome (pane headers, Browser bars, dividers) all draw inside the one
host DOM. The native Browser page is a child window, so anything that must sit above it is routed through airspace.

### MNU-01: Menus are DOM, never native popup menus
- Applies-To: src-tauri/**, web/context_menu.js, web/menu_items.js, web/composer_menu.js
- Guard: menus_overlays:no-native-popup-menu
- Rule: Context menus and popovers are rendered by the DOM menu engine (`web/context_menu.js`); never `TrackPopupMenu`, `CreatePopupMenu` or a Tauri `popup_menu` over a WebView2 (the tray icon's shell menu is the only native menu).
- Safe-Wrapper: `createContextMenu()` in `web/context_menu.js`

### MNU-02: Every modal and un-mirrored menu is visible to airspace
- Applies-To: web/airspace.js, web/context_menu.js, web/composer_menu.js, web/app.js
- Guard: menus_overlays:airspace-covers-overlays
- Rule: `web/airspace.js` watches every modal (`#modalBack`, `.modal-overlay`, `dialog[open]`, `#lightbox`, …) and, as a safety net, every flat menu that could NOT be mirrored (`.ctx-menu`, `.menu`, `[role='menu']` without `data-overlay-mirror="1"`), plus the 4 × 4 point probe, drag and auto-hide checks, so the native Browser page yields to them; popovers are handled by MNU-07 instead (in-flow, clamped or mirrored), never by a freeze.

### MNU-03: Tooltips never cover the hovered control
- Applies-To: web/app.js, web/styles.css
- Guard: MANUAL
- Rule: Place tooltips cleanly above or below the hovered button/row; they must never overlap the control they describe.

### MNU-04: Over-page toasts stay compact
- Applies-To: web/styles.css, web/api.js, web/airspace.js
- Guard: menus_overlays:toast-over-page-compact
- Rule: `.toast.over-page` forces `bottom: auto !important` and `toast()` clears the inline `bottom`, so `top` and `bottom` can never combine into a stretched vertical box.

### MNU-05: Solo stage panes have no tab header
- Applies-To: web/styles.css, web/flex_dock.js
- Guard: menus_overlays:solo-stage-no-header
- Rule: Single-panel stage panes (`browser`, `chat`, `diffs`, `terminal`, `plan`, `board`, `arcade`, `scheduled`, `sketch`, `media`) hide `.dock-head` via `data-stage="solo"`.

### MNU-06: Browser bar geometry and edge docking
- Applies-To: web/styles.css, web/browser_bar_layout.js, web/browser_panel.js, web/flex_dock.js
- Guard: menus_overlays:browser-bar-geometry
- Rule: Horizontal Browser bar rows stay `36px` tall; inner Browser dividers stay muted until hovered while main dividers keep the accent; dragging empty Tabs/Address space docks that strip Top/Left/Right/Bottom (or 2-row stacked); double-clicking a divider docks its panel/bar into an edge chevron tab, and items docked on one edge share ONE stacked chevron that restores in strict LIFO order.
- Safe-Wrapper: `pushEdgeDock()` / `removeEdgeDock()` in `web/browser_bar_layout.js`

### MNU-07: Popovers mirror or stay in-flow instead of dodging or freezing video
- Applies-To: web/airspace.js, web/app.js, web/context_menu.js, web/browser_panel.js, web/browser_data.js, web/styles.css, web/popover_room.js, web/top_notices.js, web/lens_zoom.js
- Guard: menus_overlays:popovers-mirror-or-inflow
- Rule: No popover may freeze a playing Browser video or be pushed sideways around it. Browser find bar, drawer, omnibox and bookmark popover are in-flow (`.br-find` / `.br-omnibox` / `.br-pop` rows of `.br-center`, `.br-drawer` a column of `.br-mid`, `transition: none`, never `position: absolute|fixed`) so the stage shrinks and WebView2 re-syncs; the composer, slash and context popovers clamp their height to the room above the composer inside the Chat pane (`watchPopoverRoom()`) and are never wider than that pane minus a margin, centered with `left: 0; right: 0` for the two that share the composer's column (v2.12.0); the update card and lens pill move into the top bar (`#tbNotices`) while the Browser is visible; top-bar `.menu` dropdowns, •••, profile and bookmark-folder menus that would reach over a live page open through the mirrored DOM menu engine (`mirrorTopMenu()` → `createContextMenu()`); and none of these classes appear in airspace's `MENU` freeze list. `dodgeTopMenuFromBrowser` and `clampAvoidRect` stay deleted. A Left Alt+Wheel lens over the Browser pane drives native `browser_native_lens_zoom`, and elsewhere zooms only the hovered pane.
- Safe-Wrapper: `mirrorTopMenu()` in `web/app.js` + `watchPopoverRoom()` in `web/popover_room.js` + `createTopNoticeDock()` in `web/top_notices.js`

### MNU-08: No horizontal or resting scrollbars
- Applies-To: web/styles.css, web/side_preview.js, web/bees_panel.js, web/studio_hive_view.js, web/studio_setup.js
- Guard: menus_overlays:no-resting-scrollbars
- Rule: `web/styles.css` never uses bare two-axis `overflow: auto|scroll` or `overflow-x: auto|scroll` (use `overflow-y: auto; overflow-x: hidden`); sidebar / dock scroll areas (`.dock-body.scroll`, the Bees sections, `.sp-body`) set `scrollbar-width: none` so no scrollbar paints at rest or on hover, while wheel / touch / keyboard scrolling keep working; a zoomed Side Preview image pans on both axes through `panHost()` / `panBy()` (drag, Shift+wheel, arrow keys; the plain wheel zooms, MNU-13) inside an `overflow: hidden` box.
- Safe-Wrapper: `panHost()` / `panBy()` in `web/side_preview.js`

### MNU-09: Strips drag from empty space, never a visible grip
- Applies-To: web/browser_panel.js, web/browser_strip.js, web/flex_dock.js, web/quick_launch.js, web/index.html, web/hold_move.js, web/styles.css
- Guard: menus_overlays:no-visible-drag-grips
- Rule: The Browser Tabs / Address strips, fixed-height dock boxes, the Quick Launch bar and the inline Commands strip render no dotted grip (`br-strip-grip`, `dock-box-grip`, `ql-grip`, `cmd-grip`); each is dragged from its own empty space (`wireStripDockDrag()`, the Quick Launch bar `pointerdown`, and `[data-drag-space]` strips picked up by `web/flex_dock.js`), so nothing loses dragability. In-page `page_dock_init.js` docking grips are separate and stay.
- Safe-Wrapper: `data-drag-space="<panel>"` + `DRAG_SPACE_SKIP` in `web/flex_dock.js`

### MNU-10: The shared modal backdrop has one owner at a time
- Applies-To: web/app.js, web/settings_modal.js, web/chat_import_modal.js, web/studio_setup.js, web/project_wizard.js, web/studio_hive_view.js, web/methods_upgrade.js
- Guard: menus_overlays:modal-back-one-owner
- Rule: Everything that writes into `#modalBack` first ends the dialog living there: `modal()` calls `dismissActiveModal()`, Import chats its `dismissOpen()` hook, Settings calls its `dismissHosted()` hook on open and close. A dialog module that keeps a "still open" session checks that its element is connected and its backdrop shown before reusing it, else ends the old session and opens anew (Studio Setup, Guided Project Creator). Its own Escape handler gives way only to a dialog ABOVE it (`overlayAbove(el)`): opened over Settings it sits inside a `.modal-overlay` itself, and bailing on that one would let the generic handler drop unsaved input without asking. Delegated click handlers on a bar only accept a `closest()` match INSIDE that bar, so a `data-*` state flag on an ancestor can never swallow its buttons. A dialog opened from another one (Audit & Upgrade over Studio Setup) goes through `modal(html, { overlay: true })` and repaints only inside its root element, so `modal()` keeps Escape, Tab and the focus return.
- Safe-Wrapper: `dismissActiveModal()` + `dismissHostedModal()` in `web/app.js` + `overlayAbove()` in `web/studio_hive_view.js`

### MNU-11: A panel view the user opened always shows
- Applies-To: web/app.js, web/v2_ui_bridge.js, web/dock_density.js, web/styles.css
- Guard: menus_overlays:opened-panel-view-shows
- Rule: A view opened inside a dock panel (LIVE USAGE's Ledger) is visible at once whatever its data: controls plus a plain loading / empty / failed line, never an empty box. While it is open (`data-ledger-open="1"`) auto density may not pick `ultrathin`, the panel's normal content steps aside and the pane body scrolls up / down; opening and closing re-pick the density at once with `dockDensity.refresh(id)`, so the old view comes back exactly. The same holds when even the tightest allowed density does not fit: `data-dd-scroll` lets the pane body scroll up / down instead of clipping.
- Safe-Wrapper: `onToggle` of `attachUsageLedgerSummary()` + `refresh(id)` of `createDockDensity()`

### MNU-12: A tooltip keeps its text inside its box and its box inside the window
- Applies-To: web/app.js, web/usage_chart.js, web/styles.css
- Guard: menus_overlays:tooltip-contained
- Rule: `.tooltip` and `.u-tip` take their width from the text (`width: max-content` with a max-width) and break anywhere, so a long path or link without spaces wraps instead of running out of the dark box. The size is measured after wrapping. Text that is too tall for both sides of the control is cut at the roomier side (at the window's height when a very tall control leaves no room at all), and left, top, right and bottom are clamped last, so the box never leaves the window and an ordinary tooltip never covers its own control. The Live Usage tooltip follows the same order inside its pane (`placeTipY()`).
- Safe-Wrapper: `show()` of the shared tooltip in `web/app.js` + `placeTipY()` in `web/usage_chart.js`

### MNU-13: The wheel over a large picture zooms that picture, and only that picture
- Applies-To: web/image_zoom.js, web/app.js, web/side_preview.js, web/image_annotator.js, web/sketchpad.js, web/project_wizard.js, web/styles.css
- Guard: menus_overlays:picture-wheel-zoom
- Rule: The full-window viewer (`#lightbox`), the picture view of the Guided Project Creator (`.pw-zoom`), both Sketchpad boards and the Side Preview zoom around the cursor with a plain mouse wheel, no Ctrl needed. The handler cancels and stops every wheel event over the picture, so the page behind never scrolls and neither the pane zoom nor a page zoom starts. `createImageZoom()` is the one engine for the first four (one CSS transform inside an `overflow: hidden` box, a % readout, Fit, double click back to Fit, drag to pan once the picture is larger than its box); the Side Preview keeps its own pan box (MNU-08) and shares the wheel math. Where the left button draws, panning is the middle button or Space + drag, and points are always read from live rectangles, so ink stays exact at every zoom. A pan press is swallowed at Fit too, where nothing can move: it never becomes a stroke (only the left button draws, one pointer at a time). A color or tool that was only clicked does not take Space away from panning; a text field and a control reached with the keyboard keep it. While a stroke is being drawn the wheel and the zoom keys do nothing. Ctrl + wheel over the chat scales the Chat pane only: the Side Preview sits inside that pane and cancels its zoom through `--pane-zoom`, and Ctrl + wheel anywhere on the Side Preview stops there. Ctrl + = / - / 0 and the Left Alt lens go to an open full-window picture first (`topImageViewer()`), also when it was opened from inside a dialog.
- Safe-Wrapper: `createImageZoom()` + `wheelFactor()` in `web/image_zoom.js`

### MNU-14: Nothing visible is cut off by more than one pixel
- Applies-To: server/clip_check.mjs, scripts/clip_check.mjs, server/live_harness.mjs, server/live_test.mjs
- Guard: menus_overlays:clip-check-guard
- Rule: `findClips()` says for every visible control, text and panel by how many pixels a surrounding box or the window cuts it off, and more than 1 px (`CLIP_TOLERANCE_PX`) is a finding. A page is measured at 100% zoom, at 130% zoom and in a narrow window (`CLIP_VIEWS`); a view that could not be measured fails the check. What can be scrolled to is not cut off, but a page that is wider than its window is, unless it asks for a sideways scroll itself. Something completely out of sight (a closed drawer) is hidden, not cut. A text that ends in "…" on purpose may be cut at its right edge only. `data-clip-ok` marks an intended cut. The geometry is pure and starts nothing: tests drive it with `scripts/clip_check.mjs`, the app with the built-in Browser (BRW-03).
- Safe-Wrapper: `measureClips()` + `findClips()` + `clipReport()` in `server/clip_check.mjs`

### MNU-15: The top bar, the slash menu and the council seats never cover or cut a name
- Applies-To: web/flex_dock.js, web/council_settings.js
- Guard: menus_overlays:names-stay-readable
- Rule: Every button of the top bar can be clicked at its exact middle at 1440 x 900 and 960 x 720, at 100% and 130% zoom, with the window buttons shown: the right side is as wide as its buttons and never slides over the tabs, labels give way to icons below `TOPBAR_SHAPE.narrow`, and below that all buttons get narrower together. A slash command wraps before it is cut, because its name is what the user types. A council seat says why it cannot sit on a row of its own, so its model name and its effort stay free. tests/v2170_final_qa_fixes.test.mjs measures all three in a real page.
- Safe-Wrapper: `TOPBAR_SHAPE` in `web/flex_dock.js`

### MNU-16: A dialog is never larger than its backdrop
- Applies-To: web/styles.css, web/settings_modal.js, web/app.js
- Guard: menus_overlays:dialog-fits-backdrop
- Rule: `vw` and `vh` do not follow a CSS `zoom`, percent of the parent does. So `.modal-back` is a grid with one `minmax(0, 1fr)` cell, and `.modal` is capped with `max-width` and `max-height` in percent of it (24 px less than the backdrop). A dialog may ask for any size in `vw` / `vh`, but a `max-height` of its own always contains that same cap. A small dialog with more text than fits scrolls up and down. Settings gives its list and margins less room in a narrow window (`@container options`), so no page needs a sideways scroll. tests/v110_royal_sky.test.mjs measures it at 1440 x 900 and 960 x 720, at 100% and 130%.
- Safe-Wrapper: `.modal-back` + `.modal` in `web/styles.css`

### MNU-17: A click in the chat survives a redraw
- Applies-To: web/press_guard.js, web/app.js
- Guard: menus_overlays:click-survives-redraw
- Rule: A browser sends "click" only when the mouse goes down and up on the same element. The chat is redrawn by live events, so a button replaced in between loses the click without a word. `renderChat()` first asks `chatPress.defer()`: while a control in the chat is pressed, the redraw waits until right after the click, for 1.2 seconds at most. Marking text, opening another chat and forced redraws never wait.
- Safe-Wrapper: `createPressGuard()` in `web/press_guard.js`

---

## Mechanism: Background Commands

Every background child process must start without a console window (no `conhost.exe` flash on Windows 10/11) and
must never inherit the server's per-launch `HIVEMIND_ACCESS_TOKEN` or its
Royal-Sky signing key `HIVEMIND_SKY_KEY`.

### BG-01: Node child processes never show a console
- Applies-To: server/**
- Guard: background_commands:node-spawn-hidden
- Rule: In `server/`, every `spawn`/`execFile`/`fork` call either goes through the hidden wrappers or passes `windowsHide: true` itself; only `launchDesktop()` (GUI launchers only) may run unhidden.
- Safe-Wrapper: `spawnHidden()`, `execHidden()`, `execHiddenAsync()` in `server/subprocess.mjs`

### BG-02: Wrappers force hidden windows and strip the token
- Applies-To: server/subprocess.mjs, server/runners.mjs
- Guard: background_commands:wrappers-hide-and-strip
- Rule: `spawnHidden()` / `execHidden()` always pass `windowsHide: true` and an env without `HIVEMIND_ACCESS_TOKEN` and `HIVEMIND_SKY_KEY` (any letter case), and bee runs build their env with `stripAccessToken()`.
- Safe-Wrapper: `stripAccessToken()` + `withZeroFlashEnv()` in `server/subprocess.mjs`

### BG-03: PowerShell runs hidden with no profile
- Applies-To: server/**
- Guard: background_commands:powershell-hidden-args
- Rule: Every PowerShell launch from `server/` passes `psHiddenArgs()` (`-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden`).
- Safe-Wrapper: `psHiddenArgs()` in `server/subprocess.mjs`

### BG-04: Rust console tools use CREATE_NO_WINDOW
- Applies-To: src-tauri/src/**
- Guard: background_commands:rust-no-console
- Rule: Non-test Rust code that starts a console program (`cmd`, `powershell`, `taskkill`, `reg`, `git`, `node`, …) sets `.creation_flags(CREATE_NO_WINDOW)` on that `Command`.
- Safe-Wrapper: `royal-swarm-desktop-studio.exe --exec-hidden` relay (`src-tauri/src/main.rs`)

### BG-05: CLI auto-update is opt-in, hidden and gated
- Applies-To: server/cli_watcher.mjs, server/v2_routes.mjs, web/v2_options_panel.js
- Guard: background_commands:cli-update-gated
- Rule: `createCliWatcher()` defaults `autoUpdateEnabled` to `false`; only the user's own toggle (`POST /api/v2/cli-watcher/config` or `POST /api/v2/cli-updates/config { autoUpdateClis }`) persists it in `cli_watcher_state.json`. v2.5.0: the update method follows the install channel detected from the RESOLVED executable path (`detectInstallChannel()`: `"npm"` for npm globals / `node_modules` / `.cmd` shims, `"native"` for the vendor's own folders such as `Claude-Data`, `AppData\Local\agy`, `OpenAI\Codex\bin`, else `"unknown"`): a confirmed native install of an allowlisted CLI runs ONLY its official self-update `[<resolved exe>, ...NATIVE_UPDATE_ARGS[cliId]]` (`claude update`, `agy update`, `codex update`; the target must be that CLI's own absolute binary, `nativeExeOk()`), while npm / unknown installs of a `WATCHED_CLIS` entry with a valid `npmPackage` run exactly `npm install -g <npmPackage>@latest` (never npm for a native install) through the ABSOLUTE npm launcher from `resolveNpmCommand()` (`npm.cmd` next to `node.exe` / on PATH on Windows — a bare `npm` never starts there). Cursor / Grok binaries are looked up in discovery's `extraClis` too (`cliBinaryPath()`). Both go through `execHiddenAsync` (BG-01..BG-03, argv only, never `shell: true`), bounded by `UPDATE_TIMEOUT_MS`, only AFTER `canAutoUpdate()` allowed it (never while pinned or while a bee uses that CLI; a manual Update Now passes `forceManual: true` but is still blocked by pins / busy bees) and inside the shared `cliLock.withLock()` (V2M-04); they require a valid pre-update version (probed first when unknown), re-resolve the executable after the install, re-probe it (a failed `--version` is never parsed) and report `updated` ONLY when `compareSemver(new, old) > 0` (`downgraded` / `unchanged` / `unverified` are `ok: false`). The 6-hour background check (`startAutoUpdateTimer()`) is `.unref()`'d, does nothing at all (no probe, no network) unless auto-update is on, and `v2.close()` stops it.
- Safe-Wrapper: `updateCli()` + `autoUpdateTick()` in `server/cli_watcher.mjs`

---

## Mechanism: Model Catalog

v2.5.0 hot model catalog: new models (e.g. Opus 5.6) reach the pickers and seat defaults without a release, strictly
inside each seat's own model family, gated on what the installed CLI can really run, and never over a user's pin.

### MOD-01: One family-preserving seat model resolver with numeric revisions
- Applies-To: server/cli_models.mjs, server/model_updater.mjs, server/index.mjs, models.json
- Guard: model_catalog:sole-seat-resolver
- Rule: `resolveSeatModel()` in `server/cli_models.mjs` is the ONLY resolver of a seat's default model (`applyModelOverlay()` calls it for every CLI seat; no second resolver / revision comparator anywhere in `server/`). Order: (1) the chat's own Direct pick (that chat only, never written to `modelPins`); (2) `modelPins[seat]` (present = pinned, absent = Follow latest) kept as-is, flagged `pinUnavailable: true` only when live evidence shows it unusable and `upgradeAvailable: { id, label }` when a newer eligible same-family model exists; (3) the highest eligible revision inside the baseline's own family (the built-in default, or a catalog / Codex-flagship designated default) — `compareRevision()` compares numeric tuples part by part (`[5, 6] > [5, 5]`, `[5, 10] > [5, 9]`, never lexical), never a cross-family move and never below the baseline; `claude` / `fable` need a candidate's `minCliVersion` met by the installed claude version (`compareSemver()`), `gclaude` / `gemini` need positive FRESH `agy models` evidence for the EXACT final `agyModelId(id, effort)` among the raw listed ids (a `-low`-only listing never promotes a `-medium` dispatch; a remote designated baseline never bypasses it), `codex` needs Codex `models_cache.json` evidence; (4) the last accepted compatible default; (5) a safe eligible built-in, else `{ id: null, unavailable: true }`. Session-only `suppressed` ids (a CLI rejected them at runtime; a `<seat>:<id>` entry from `modelUpdates.suppress(seat, id)` applies to that seat only) are never auto-retried — the orchestrator's `noteUnsupportedModel()` suppresses a rejected AUTO-PROMOTED default and posts a "Retry with <model>" suggestion instead, and a warm resumed Queen session keeps the model it started with (`thread.cliSessionModels`) until a fresh session begins. `models.json` stays `schema: 1` with conservative legacy `default` fields (v2.4.x compatible) and additive `family` / `revision` / `minCliVersion` metadata (`tests/models_json_schema.test.mjs` in CI).
- Safe-Wrapper: `resolveSeatModel()` + `compareRevision()` in `server/cli_models.mjs`

### MOD-02: model_updater.mjs is the sole catalog cache writer and never writes pins
- Applies-To: server/model_updater.mjs, server/index.mjs, server/backup_sync.mjs, server/v2_routes.mjs
- Guard: model_catalog:sole-cache-writer
- Rule: Only `server/model_updater.mjs` writes `<dataDir>/models_catalog_cache.json` (`saveOverlayCache()` → `writeJsonAtomic()`; a failed write keeps the overlay for this session and reports `cacheWrite: { ok: false, notice: "Session only" }`). It stores model ids, labels, efforts, revision metadata, `agy models` ids and timestamps only (no `exePath`, env, home folder or credential — DAT-04) and is listed in `BACKUP_DISPOSABLE` (DAT-03). Each `(provider, model)` is merged field by field: live CLI evidence is the authoritative ceiling, the remote `models.json` adds `label` / `family` / `revision` / `minCliVersion`, built-ins are the offline baseline. A refresh only READS `settings.modelPins` — it never writes them; a pinned seat moves only through Settings or an explicit `POST /api/v2/cli-updates/upgrade-pin` click, validated by `isFamilyUpgrade()` against the REAL installed CLI versions and live listings (no fabricated version / evidence) with the pins re-read after awaiting discovery; Settings syncs its draft + baseline through `onPinUpgraded`. The remote repo defaults to `DEFAULT_REPO` and a failed online refresh returns `ok: false` + `error`. Only the `local` scope probes binaries / `agy models` / the Codex cache, and BYOK `/models` calls (saved API keys) run only on a `manual` refresh. Refreshes are single-flight with escalation (`createRefreshCoordinator()`: a covered request shares the running pass, a wider manual / network request queues at most ONE widened follow-up); online auto-refresh (`settings.autoRefreshModels`, default ON) and local reconcile (`settings.autoReconcileLocal`, default ON) run on their own `.unref()`'d timer (`startModelAutoRefresh()`), independent of the opt-in CLI auto-update. "New models ready: Opus 5.6" / "available" notices go out once per seat / model through the deduplicated `announced` ledger on the existing `models` SSE event; fresh sessions pick up the resolved default immediately.
- Safe-Wrapper: `refreshModels()` + `saveOverlayCache()` + `createRefreshCoordinator()` in `server/model_updater.mjs`

### MOD-03: `agy models` runs only from cli_models.mjs, hidden and bounded
- Applies-To: server/cli_models.mjs, server/index.mjs, server/orchestrator.mjs, server/runners.mjs
- Guard: model_catalog:agy-models-bounded
- Rule: `agy models` is spawned ONLY by `listCliModels("agy")` in `server/cli_models.mjs`, through `execHiddenAsync` (BG-01..BG-03) with `timeout` <= 8 s (`AGY_MODELS_TIMEOUT_MS`), `maxBuffer: 2 MiB` and the child-only `AGY_CLI_DISABLE_AUTO_UPDATE=true`; it is skipped while an update / install holds the agy CLI (`cliLock.holder("agy")`) and only runs on a manual / local-reconcile refresh from `server/index.mjs`, never per chat turn. Output is untrusted data: a UTF-8 BOM is stripped, only `<id>\t<Label>` rows with a valid id are kept, and `foldAgyRows()` folds `-low` / `-medium` / `-high` / `-xhigh` variants into one entry while special ids such as `gemini-pro-orchestrator` keep their exact id with no invented effort suffix.
- Safe-Wrapper: `listCliModels()` + `foldAgyRows()` in `server/cli_models.mjs`

### MOD-04: "Retry with <model>" never truncates the chat
- Applies-To: web/app.js, server/index.mjs, server/state_store.mjs, server/orchestrator.mjs
- Guard: model_retry:non-destructive-retry
- Rule: The "Retry with <model>" button on an unsupported-model notice (`meta.unsupportedModel`, shown only when it carries an explicit `retryModel` and is not `retried`) calls `retryUnsupportedModel()`, which POSTs `{ messageId, fallbackModel }` to `POST /api/threads/:id/retry-model` — never `edit-resend` / `regenerateReply()`. The route resolves the failed run's own prompt through the pure-read `store.unsupportedRetryTarget()` (400 unless `fallbackModel === retryModel`, 409 when already retried or a plan waits), answers 409 when the seat's live resolved model is no longer that `retryModel`, marks the notice `retried`, and re-sends the prompt as a NEW message through `orchestrator.submitMessage()` (`meta.retryOf`), so later messages are never truncated and CLI sessions are never cleared.
- Safe-Wrapper: `unsupportedRetryTarget()` in `server/state_store.mjs` + `retryUnsupportedModel()` in `web/app.js`

---

### MOD-05: The difficulty tier picks only Claude models the resolver accepted
- Applies-To: server/router.mjs, server/orchestrator.mjs, server/studio.mjs, server/model_updater.mjs, web/settings_modal.js
- Guard: model_catalog:difficulty-tier
- Rule: `pickClaudeTier()` in `server/router.mjs` is the only place that swaps a Claude seat's model for a task (light Sonnet 5.6, standard Opus 5.5, deep Opus 5.6; the Antigravity Claude seat keeps Sonnet 5.5 as its light model; attempt 2 or later is always deep). It returns null, so the seat keeps its own model, when `settings.smartModelTiering` is false, for another vendor's seat, for a pin on the card (`modelPins[seat]`, `modelSource === "pin"`) and when the item names a model; the Queen, the Scout slot, manual slash bees, a pinned Lead and climb critics never reach it. A model in `blockedModels` (CLI older than `minCliVersion`, version unknown, rejected at runtime) or `unlistedModels` (missing from a fresh `agy models` listing) is never asked for, and Opus 5.6 and Sonnet 5.6 only on a `claude` seat that `resolveSeatModel()` resolved; otherwise Sonnet 5.6 steps down to Sonnet 5.5 (`slotModelForSeat()` does the same for the Scout and Fast Coordinator slots), and otherwise the next lower tier or the seat's model runs and the reason says so. A tiered model the CLI rejects is suppressed like an auto-promoted default (`tieredModel` -> `noteUnsupportedModel({ tiered })`), never treated as the user's choice; for a Lead only a model named in the pin is (`pickLead().modelPinned`), so an unpinned or seat-only Lead on the seat's default stays recoverable. For bees and Leads only the CLI's error and stderr count as a rejection, never their answer text. With `specialtyRouting: false` the specialty does not count for the difficulty either. A suggested Lead names the seat's own model, because Use turns it into a pin. A failover to another seat drops a model the item named. The chosen model and why go into the worker's `routingReason`.
- Safe-Wrapper: `pickClaudeTier()` + `difficultyOf()` in `server/router.mjs`

### MOD-06: The effort level the user chose is the level the CLI gets
- Applies-To: server/discovery.mjs, server/runners.mjs, server/orchestrator.mjs, server/state_store.mjs, server/model_updater.mjs, web/shared_utils.js, web/settings_modal.js, web/studio_setup.js, web/council_settings.js, web/composer_menu.js
- Guard: model_catalog:no-silent-effort-downgrade
- Rule: `MODEL_EFFORTS` in `server/discovery.mjs` is low, medium, high, xhigh, max, ultra, and every model lists the levels its CLI really has: Opus, Fable and Sonnet up to Max, GPT-6 Astra up to Ultra, Neon up to Extra, Haiku none. Codex's "persistent" and Claude's Ultracode are not levels and are never offered. `sentEffort()` is what the command line carries; for a level from the list it is that same level. Codex gets `--effort <level>`; only a build whose own help lacks that flag (`probeCodexEffortFlag()`, false and not null) gets `-c model_reasoning_effort`. A council seat whose model lacks the chosen level is refused with the reason (`strictEffort`). Everywhere else `closestEffort()` takes the nearest level the model has, never the model's default in place of a higher wish, and the bee shows the level that ran beside the one that was asked for. Pickers build their options from the chosen model (`effortOptionsHtml()`), never from a fixed list. Ultra is never a default.
- Safe-Wrapper: `closestEffort()` in `server/discovery.mjs`, `sentEffort()` in `server/runners.mjs`, `effortOptionsHtml()` in `web/shared_utils.js`

## Mechanism: CLI Plugins

v2.5.0 Unified CLI Plugins & Skills: Claude Code, Antigravity (`agy`) and Codex plugins are discovered and changed
through their OWN CLIs, from one backend module, with server-side target resolution, explicit approval of any command
a plugin declares, and honest per-CLI reach. Read-only runs never fire a third-party hook.

### PLG-01: One plugin spawner, server-resolved targets, no blind approval
- Applies-To: server/cli_plugins.mjs, server/index.mjs, server/v2_routes.mjs
- Guard: cli_plugins:sole-plugin-spawner
- Rule: `server/cli_plugins.mjs` (`createCliPlugins()`, created only in `server/index.mjs`) is the ONLY file that builds a CLI `plugin` argv; it runs every command through `execHiddenAsync` (BG-01..BG-03, fixed argv arrays, no `child_process` import, never `shell: true`) and never passes `-y` / `--yes` / `--bare`. A Browse install sends only `{ cli, catalogId }`: the server maps `entryNames[catalogId]` to `<name>@<marketplace>` and requires exact membership in the CURRENT `available` snapshot (a `plugin_01…` id, UUID or display name never reaches argv; unresolved listings stay details-only, `installable: false`); `uninstall` / `enable` / `disable` / `update` need an id from the last successful installed probe (`@builtin` entries are toggle-only). Every argv id passes `validatePluginTarget()` (`PLUGIN_TARGET_RE` `^[A-Za-z0-9][A-Za-z0-9._-]{0,80}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,80})?$`, no leading `-`, `..`, whitespace, control chars, slashes or UNC); an agy `+ Add` source is a `GITHUB_URL_RE` URL or a canonical absolute local folder (no UNC, drive root, symlink or junction). Review tiers come from an EXACT allowlist (`reviewTierOf()`: `anthropic` / `official` → `anthropic`, `partner` → `partner`, everything else `none`), and a reviewed listing whose published entry lacks a matching sha is `unpinned` (`pinnedReview()`). Mutations are two-step: `planMutation()` returns a single-use 5-minute plan token bound to `{ cli, action, pluginId, sha, catalogRev }` plus the exact catalog entry snapshot (`repoUrl`, `version`, `sha`, `reviewTier`) with an explicit "Unreviewed" / "Unpinned" warning; `revalidatePlan()` re-checks it (409 on any change) inside the lock right before EVERY spawn, including the `--accept-command` retry; `applyMutation({ planToken, acceptCommandToken })` revalidates, runs inside `cliLock.withLock(cli, { op: "plugin-mutation" })` (409 `CLI_BUSY`), installs Claude plugins as `plugin install <pluginId> -s user --json`, parses the LAST stdout line even on a nonzero exit and, when it carries a `shownCommand`, releases the lock and answers `needs_command_approval` with a server-held `acceptCommandToken` — only for the COMPLETE verbatim text (`shownCommandText()`: newlines kept, other control / bidi chars shown as escapes, missing / empty / > 16 KiB refused with no token), rendered whole in a `<pre>`; only that token re-runs the install with `--accept-command <server-held sha256>`. Every mutation re-probes the installed list under the lock (`verified | unchanged | unverified | failed`), then calls `extChanged()` (existing `extensions` SSE). Codex `enable` / `disable` / `update` and agy `update` answer an honest `400 { unsupported: true }`; agy / Codex `--json` support is detected from `plugin --help` once per CLI version.
- Safe-Wrapper: `planMutation()` + `applyMutation()` + `validatePluginTarget()` in `server/cli_plugins.mjs`

### PLG-02: Plugin discovery is bounded, dormant and disposable
- Applies-To: server/cli_plugins.mjs, server/index.mjs, server/backup_sync.mjs, web/plugins_store.js, web/styles.css
- Guard: cli_plugins:bounded-dormant-probes
- Rule: Every CLI call in `server/cli_plugins.mjs` has a `timeout` and a `maxBuffer`: `plugin list --json` 8 s / 2 MiB (agy with the child-only `AGY_CLI_DISABLE_AUTO_UPDATE=true`), `plugin list --available --json` 20 s / 16 MiB (`AVAILABLE_MAX_BUFFER`) with the UTF-8 BOM stripped (`stripBom()`) before `JSON.parse`, run only on panel open or an explicit Refresh (Codex `--available` only on Refresh). Nothing probes at startup or inside `GET /api/extensions`: `cliPlugins.refresh()` runs only from the `/api/cli-plugins/*` routes (`POST /api/cli-plugins/refresh` answers 202), single-flight per CLI with stale-while-revalidate, the last known-good snapshot kept on failure / timeout, every snapshot tagged `fresh | stale | probing | timeout | missing`, probes skipped while `cliLock.holder(cli)` is set, and `cliWatcher` `onUpdated(cliId)` marks that CLI stale (`markStale()`). Codex falls back at once to `~/.codex/skills`, `<project>/.agents/skills` and `~/.codex/config.toml`. Claude's `plugin-directory-cache-v2.json` is read with `fs.promises` (16 MiB cap), parsed once per `(mtimeMs, size)`, keeps only `claude_code` surfaces and drops the review badge of a listing whose published sha differs from `reviewed_commit` (`unpinned`). Queries are bounded server-side: `GET /api/cli-plugins/catalog` clamps `limit` to `MAX_CATALOG_LIMIT` (<= 48) and `q` to 80 chars with page-replace cursors, `GET /api/cli-plugins/shelves` returns at most 8 shelves of 6 (Anthropic Official, Partner Reviewed, keyword categories; reviewed-only unless `showUnreviewed=1`; "Your plugins" never lists `@builtin`). Every probe captures the per-CLI generation (`s.gen`); a mutation or `markStale()` bumps it, so a slower older probe is discarded and never resurrects a removed plugin. Claude's local directory is read on every catalog query (details-only until `available` arrives). `<dataDir>/cli_plugins_cache.json` is written atomically by `sanitizeCacheForDisk()` with only `CACHE_FIELDS` (`id`, `pluginId`, `name`, `version`, `enabled`, `reviewTier`, `marketplace`, `sha`, `category`, `type`) and timestamps — no free-text description / keywords / scope — no `exePath`, path, env or token (DAT-04) — and is listed in `BACKUP_DISPOSABLE` (DAT-03). The storefront (`web/plugins_store.js`, Settings › Extensions & Plugins, DOM-only inside `#modalBack`) pages with a cursor that REPLACES the page (`PAGE_SIZE` 24, `export const MAX_CARDS = 48` hard cap via `applyPage()`, one shared Browse budget across "Your plugins" + page / shelves + RSDS cards via `allocateBrowseCards()`; never `insertAdjacentHTML` / `.append()` / `innerHTML +=` / item concatenation), and every `.plg-*` rule in `web/styles.css` has no `backdrop-filter`, no `will-change` (GPU-09) and no two-axis / horizontal `overflow: auto|scroll` (MNU-08); the header is opaque and non-sticky, and the search input is rendered once so focus and caret survive every re-render.
- Safe-Wrapper: `refresh()` + `sanitizeCacheForDisk()` + `catalog()` in `server/cli_plugins.mjs` + `applyPage()` in `web/plugins_store.js`

### PLG-03: Read-only runs fire no hooks and bees see honest, per-CLI skills
- Applies-To: server/runners.mjs, server/extensions.mjs, server/orchestrator.mjs, server/index.mjs, server/cli_plugins.mjs
- Guard: cli_plugins:readonly-hooks-and-skill-summary
- Rule: Every read-only Claude run (fresh or resumed Queen, Read-Only bee, END NOW) passes `--settings {"disableAllHooks":true}` (`CLAUDE_READONLY_SETTINGS`) next to `--strict-mcp-config`, so no plugin or user hook fires inside it; never `--bare` (it breaks Claude Max OAuth). `server/extensions.mjs` discovers `~/.codex/skills` (`codex`) and `<project>/.agents/skills` (`project-agents`), `bridgeTargetInfo("codex").skillSources` is `["codex"]` (no self-copy), and ONE exported `SKILL_PRIORITY` drives `findSkillForSlash()` and `extensionsSummary()` through `skillRank()`, which ranks unknown sources LAST (999, never -1 ahead of `project`). `extensionsSummary(snapshot, { maxSkills = 40, cli })` sorts enabled skills by priority, dedupes by slug and drops the skills that `cli` loads natively (`NATIVE_SKILL_SOURCES`) BEFORE slicing to `maxSkills`; skills of Antigravity plugins (`antigravity-plugin`) work in no other CLI, so a bee of another CLI never hears about them, and they leave before the dedupe so that they hide no skill of the same name; `cli: null` (the Queen) stays unfiltered, and the orchestrator memoizes one summary per CLI per turn (`getExtensions({ project, cli })`) so each worker bee's brief matches its own CLI (`itemBriefFor()`). Reach badges come only from `computeReach()` (`native` / `bridged` only for a hash-equal `SKILL.md` copy / `none`, labelled `accountScope: "Default account"`), and 1-click Share (`POST /api/cli-plugins/share`) bridges one portable `SKILL.md` through `planBridge()` / `applyBridge({ skillIds })`, never overwriting a different existing skill.
- Safe-Wrapper: `buildClaudeArgs()` in `server/runners.mjs` + `extensionsSummary()` / `computeReach()` in `server/extensions.mjs`

### PLG-04: Skill files are symlink-safe and skill ids never collide
- Applies-To: server/extensions.mjs, server/index.mjs
- Guard: skill_files:symlink-safe-unique-skills
- Rule: `server/extensions.mjs` reads a `SKILL.md` only through `safeSkillFile(root, skillDir)`: neither the skill folder nor the file may be a symlink / junction / reparse point (`fs.lstatSync().isSymbolicLink()`) and the canonical `fs.realpathSync` of the file must stay inside the canonical skills root. Bridge skill writes go through `safeBridgeDest(skillsDir, dest)` in `planBridge()` and again right before `writeAtomic()` in `applyBridge()` (no existing symlinked component, realpath containment). Skill ids stay collision-free: a folder whose name already is its slug keeps its historical id, and any other folder slugifying to the same id (`a.b` vs `a-b`) gets a deterministic `+<8 hex>` folder tag; `POST /api/cli-plugins/share` bridges strictly ONE exact matched record (409 when an id is ambiguous) and `planBridge({ skillIds })` throws on an ambiguous id.
- Safe-Wrapper: `safeSkillFile()` + `safeBridgeDest()` in `server/extensions.mjs`

---

## Mechanism: Audio

Windows Volume Mixer branding (`src-tauri/src/audio_branding.rs`) renames only our own audio sessions, driven by
Core Audio events on one MTA worker thread. Spoken replies (Edge Online / OpenAI TTS / Kokoro / Piper / Windows Built-in)
stream sentence by sentence and must never clip, truncate or stall (AUD-06, AUD-09, AUD-10).

### AUD-01: Volume Mixer branding is event-driven
- Applies-To: src-tauri/src/audio_branding.rs, src-tauri/src/lib.rs
- Guard: audio:event-driven-no-poll
- Rule: Branding reacts to `OnSessionCreated` on every active render endpoint plus `IMMNotificationClient` rescans; no polling timer (`thread::sleep`, `recv_timeout(Duration…)`), no default-endpoint-only scan (`GetDefaultAudioEndpoint` is allowed ONLY inside `open_anchors()` for the AUD-07 silent anchors).

### AUD-02: COM audio callbacks never block
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:callbacks-only-post
- Rule: `IAudioSessionNotification` / `IMMNotificationClient` / `IAudioSessionEvents` callbacks only post a message to the worker channel; never rename, lock a mutex or walk processes on the audiosrv thread.

### AUD-03: Only our own process tree is touched
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:own-tree-only
- Rule: A session is renamed only after `session_is_ours()` proves its PID is in our own process tree, with creation times guarding against PID reuse.

### AUD-04: The audio worker never panics or spawns
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:worker-never-panics
- Rule: Non-test audio code has no `.unwrap()`, `.expect(` or `Command::new`, runs inside `catch_unwind`, and balances `CoInitializeEx` with `CoUninitialize`.

### AUD-05: Single-audio-source arbitration stays separate and conflict-only
- Applies-To: web/audio_focus.js, web/browser_panel.js, src-tauri/src/native_browser.rs
- Guard: audio:single-source-separate
- Rule: One-audio-source playback arbitration (`web/audio_focus.js`) stays strictly separate from Volume Mixer COM branding (`audio_branding.rs`), registers the incoming owner BEFORE invoking `stopSpeech()` (no synchronous reentrancy), and `MEDIA_PAUSE_JS` only pauses unmuted playing media (`!el.muted`) so muted videos never conflict with audible tabs.
- Safe-Wrapper: `createAudioFocus()` in `web/audio_focus.js`

### AUD-06: Voice output level only taps audio that already plays
- Applies-To: web/voice_level.js, web/voice.js, web/app.js, web/honeycomb_head.js
- Guard: audio:output-level-tap-only
- Rule: The AI Head lip-sync level (`voice.getOutputLevel()`) comes from `createOutputLevelMeter()` in `web/voice_level.js`, which never creates a sound of its own (no `createOscillator`, `createBufferSource`, `new Audio(` or `speechSynthesis.speak`): GPT Voice's remote stream is measured analyser-only (`tapStream()`, never connected to `destination`), each OpenAI / Edge / Kokoro / Piper sentence `<audio>` is routed element -> `AnalyserNode` -> `destination` only when the context is running (`tapElement()`, else it plays untapped), and the Windows voice drives a decaying word-boundary envelope (`pulseWord()` from `onboundary`). `web/app.js` feeds `head.setAudio()` from that level per frame - never a hardcoded constant. `reset()` (Stop / cancel) schedules the same idle `AudioContext.suspend()` (`scheduleIdleSuspend()`, `IDLE_SUSPEND_MS`) as a released tap, and a new tap / `prepare()` clears it, so a stopped voice never leaves the context running. v2.4.3: `tapElement()` is transactional — `makeAnalyser(c)` is built BEFORE `createMediaElementSource(el)` captures the element, and if routing fails after the capture the source is wired straight to `c.destination` (or the tap is returned `.broken` and `web/voice.js` `playUrl()` plays a fresh untapped `<audio>`; a routed context that is no longer running fails open the same way). `scheduleIdleSuspend()` keeps the in-flight `suspend()` as `suspendPromise`, and `prepare()` cancels the idle timer and AWAITS it before resuming, so a new sentence never routes into a suspending context. A `prepare()` that cannot resume (no user gesture, e.g. Auto-Read Aloud) caches `noGestureVerdict` until the next `pointerdown` / `keydown` or `onstatechange` → `"running"`, so later sentences never stall on the bounded wait; `speak()` / `readAloud()` start `outLevel.prepare()` concurrently with sentence 1 synthesis.
- Safe-Wrapper: `createOutputLevelMeter()` in `web/voice_level.js`

### AUD-07: Volume Mixer keeps our icon and both sliders permanently
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:mixer-icon-and-anchors
- Rule: `SetIconPath` gets a real standalone `.ico` (`include_bytes!("../icons/icon.ico")` written once, atomically, to `<dataDir>\royal-swarm-mixer.ico` by `ensure_mixer_icon()`; only if that fails the `"<exe>,0"` fallback, never with a `\\?\` prefix), because `"<exe>,0"` left the Edge logo in the Windows 10 Settings mixer and EarTrumpet. Every session we brand gets an `IAudioSessionEvents` watch whose `OnDisplayNameChanged` / `OnIconPathChanged` / `OnGroupingParamChanged` only post `Msg::Rebrand` (Chromium overwrites the brand after `OnSessionCreated`) and whose `OnSessionDisconnected` / expiry posts `Msg::Forget`; `Brander::drop` unregisters every watch. `open_anchors()` holds two silent anchor sessions (Main + Browser, `ANCHOR_KINDS`) on the default render endpoint: `IAudioClient::Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1_000_000, 0, mix format, Some(&group guid))`, the `WAVEFORMATEX` freed with `CoTaskMemFree`, branded through `GetService::<IAudioSessionControl>()`, NEVER `Start()`ed (zero CPU, zero audio), reopened when the default endpoint changes and released in `Brander::drop` before `CoUninitialize`.
- Safe-Wrapper: `mixer_icon_path()` + `open_anchors()` in `src-tauri/src/audio_branding.rs`

### AUD-08: Volume Mixer anchors recover on the same device
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:anchor-same-device-recovery
- Rule: An anchor session that disconnects or expires on the SAME default render endpoint (audio service restart, sample-rate change, exclusive-mode takeover) is reopened at once: `Msg::Forget` goes through `forget_and_recover()`, which drops that anchor slot and calls `open_anchors()`; `open_anchors()` also drops anchors whose session reports `AudioSessionStateExpired` and asks the pure `AnchorRecovery::plan()` (`Keep` / `ReopenAll` on a new endpoint / `ReopenMissing` on the same one / `Defer` / `GiveUp`), so it never returns early just because the endpoint id is unchanged. Same-device reopens back off (`ANCHOR_REOPEN_BASE_MS` doubling, capped at `ANCHOR_REOPEN_MAX_BACKOFF_MS`) and stop after `ANCHOR_REOPEN_MAX_ATTEMPTS` until the next device event (`rescan()` resets them; anchors healthy for `ANCHOR_REOPEN_HEALTHY_MS` count as fresh), with no timer or poll (AUD-01), so a dead audio service never busy-spins. Unit-tested by `same_device_anchor_reopens_after_disconnect_with_backoff_and_cap`.
- Safe-Wrapper: `AnchorRecovery` + `forget_and_recover()` in `src-tauri/src/audio_branding.rs`

### AUD-09: Edge Online speaks only complete clips, with one server retry budget and real cancellation
- Applies-To: server/edge_tts.mjs, server/voice.mjs, server/index.mjs, web/voice_engines.js, web/voice.js
- Guard: audio:edge-tts-complete
- Rule: `edgeSynthesize()` resolves ONLY after a `Path:turn.end` text frame for the current `X-RequestId` (or one without the header) with non-empty audio (`sawTurnEnd`); a `ws.onclose` / `ws.onerror` before that — judged after every earlier frame, Blob frames decoded in order — rejects `{ truncated: true }` and never resolves the partial chunks, an empty turn is rejected, and each attempt has an idle timer (`EDGE_IDLE_TIMEOUT_MS`) plus a total timeout (`EDGE_ATTEMPT_TIMEOUT_MS`) that settle once, detach the handlers and close the socket. An `AbortSignal` closes the socket at once and rejects `{ aborted: true }` (never truncation, never retried). It returns timing `metrics` only (`handshakeMs`, `firstByteMs`, `totalMs`, `attempts`) and never logs the spoken text. `server/voice.mjs` `edgeWithRetry()` owns the SINGLE retry budget (`EDGE_MAX_ATTEMPTS` = 2 fresh connections, transient failures only, inside `EDGE_TTS_DEADLINE_MS`), keeps structured errors (`needsKey`, `needsDownload`, `fallback`) and the v2.2.1 privacy rules (OpenAI runtime errors never forward to Edge, offline engines never fall back online). `POST /api/voice/tts` aborts through `res.on("close")` gated by `!res.writableFinished` (never `req.on("close")`). In the browser every `/api/voice/tts` fetch carries the streamer's per-sentence `AbortSignal` (cancel / Stop / switch abort it), the same failing Edge sentence is never retried client-side: one failure speaks just that sentence with the fallback engine (`"fallback"`), and only `TTS_SWITCH_AFTER_FAILURES` (2) consecutive or permanent failures switch the rest of the reply. Speech starts sooner because `splitSentences()` splits an over-100-char first sentence at a clause boundary 35–100 chars in, and `onFirstAudio()` fires on the real `"playing"` / utterance `start` event (`markPlaying()`).
- Safe-Wrapper: `edgeSynthesize()` in `server/edge_tts.mjs` + `edgeWithRetry()` in `server/voice.mjs` + `createTtsFailurePolicy()` in `web/voice_engines.js`

### AUD-10: The Windows voice speaks short, generation-aware chunks with a non-replaying watchdog
- Applies-To: web/voice_engines.js, web/voice.js
- Guard: audio:windows-speech-robust
- Rule: The Windows Built-in voice speaks through `createWindowsSpeaker()` only: text is cut into `windowsSpeechChunks()` of at most `WINDOWS_CHUNK_MAX` (160) characters at clause / word boundaries (Chromium silently cuts long utterances); after any `cancel()` it settles (one task tick, then polls `speechSynthesis.speaking` for up to `WIN_CANCEL_SETTLE_MS`) before `speak()`, so sentence 1 is not dropped as `interrupted`. `interrupted` / `canceled` count as success ONLY when the generation moved on (`gen !== speakGen`, an intentional Stop / switch); an unexpected one is retried once only if `onstart` never fired, and after `onstart` the chunk advances without repeating words. A progress watchdog (no `onstart` within `WIN_START_WATCHDOG_MS`, or no `onend` within `estimateSpeechMs()` + `WIN_END_SLACK_MS`) cancels and advances, never replaying started speech; no `pause()` / `resume()` keep-alive hacks.
- Safe-Wrapper: `createWindowsSpeaker()` in `web/voice_engines.js`

### AUD-11: The speaker echo guard is derived and one reconcileMic() reopens the hands-free mic
- Applies-To: web/voice.js
- Guard: audio:mic-reconcile-derived-guard
- Rule: `createSpeakerEchoGuard({ isPlaying })` derives active speaking state live from playback handles (`streamer || curAudio || curUtter || audioOut`) with NO stored `speaking` boolean that can latch shut forever. One idempotent `reconcileMic()` is the sole path that re-enables the hands-free track or restarts the recognizer after playback/thinking/tail; every site that clears `audioOut` or `streamer` (including `teardownRealtime()`, `stopSpeaking()`, `onDone`, `response.done`, and `submitLocal`) reaches `reconcileMic()`, and every capture callback checks `echoGuard.isBlocked()`.
- Safe-Wrapper: `createSpeakerEchoGuard()` + `reconcileMic()` in `web/voice.js`

---

## Mechanism: Startup & Updates

### STU-01: The backend server starts hidden
- Applies-To: src-tauri/src/lib.rs
- Guard: startup_updates:server-spawn-hidden
- Rule: The shell starts the Node server with `CREATE_NO_WINDOW`, so no console ever appears at launch.

### STU-02: Update installers run silent and hidden
- Applies-To: src-tauri/src/lib.rs, src-tauri/src/handoff.rs
- Guard: startup_updates:installer-silent
- Rule: A staged update installer runs with `/S` and `CREATE_NO_WINDOW`, bounded by a timeout, and the new version receives the same `webview_args()` through the handoff environment.

### STU-03: Installers never delete user data recursively
- Applies-To: src-tauri/nsis/**
- Guard: startup_updates:installer-no-recursive-delete
- Rule: NSIS scripts never use `RMDir /r` or wildcard `Delete`, and never delete `%APPDATA%\RoyalSwarmDesktop` or the older app's `%APPDATA%\HivemindDesktop` on install, upgrade or uninstall.

### STU-04: The launch reveal waits on a bounded ready gate
- Applies-To: web/reveal_gate.js, web/app.js, web/reveal.js
- Guard: startup_updates:reveal-gate-bounded
- Rule: The reveal gate waits for every initial panel with `Promise.allSettled` and a hard deadline, so one failing or slow panel can never abort or hang launch.

### STU-05: The setup replaces the older app and opens the new one
- Applies-To: src-tauri/nsis/hooks.nsh, tests/nsis_harness.mjs
- Guard: startup_updates:old-app-replaced
- Rule: `NSIS_HOOK_POSTINSTALL` retires an installed Hivemind Desktop when this app is completely in place, in an interactive and in a silent install alike. Its folder comes from its Uninstall entry (it may be on any drive): `InstallLocation`, else the folder of `UninstallString` when the older app is really there. It is stopped first, also under `/HMDHANDOFF`: its start screen has renamed its own exe and would otherwise put it back and go on. When it cannot be stopped, nothing of it is changed and the new app is not started next to it. "Start with Windows" is read before its uninstaller runs and written under `RoyalSwarmDesktop`, the value the shell uses. The files go through its own `uninstall.exe /S _?=<folder>` (the only child process the hooks may start), never when this app went into the same folder. Its exit code counts: after a failure `uninstall.exe` and the registry entries stay, and they also stay while a copy of the old exe is left. Exes that were renamed aside are tried again for up to 5 s; a folder that only holds other files is not waited for. A silent install that replaced it starts the new app itself, because the old updater looks for an exe that is gone; `/NORUN` and `/R` switch that off. `tests/nsis_harness.mjs` runs the real macros on stand-ins with their own names and registry keys; never run the real setup as a test on a PC with Hivemind Desktop.
- Safe-Wrapper: `HMD_RETIRE_OLD_APP` in `src-tauri/nsis/hooks.nsh`

---

## Mechanism: Settings

### SET-01: Hardware acceleration defaults on
- Applies-To: server/state_store.mjs, src-tauri/src/lib.rs
- Guard: settings:hw-accel-default-on
- Rule: `settings.hardwareAcceleration` defaults to `true` in the store and in the shell (`unwrap_or(true)`); never mask a compositing bug by forcing software rendering.

### SET-02: GPU compositing is only disabled by the user's setting
- Applies-To: src-tauri/**, src-tauri/tauri.conf.json
- Guard: settings:gpu-off-only-by-setting
- Rule: `--disable-gpu-compositing` appears only in the `WEBVIEW_ARGS_NO_GPU` constant chosen when the user turns Hardware Acceleration off; never in `tauri.conf.json` or any other non-test code.

### SET-03: Per-aspect-ratio layouts follow the user
- Applies-To: web/flex_tree.js, web/app.js, web/flex_dock.js
- Guard: settings:aspect-layout-forks-on-edit
- Rule: Other aspect ratios (`32:9`, `21:9`, `9:16`, `Narrow`) start identical to the user's own `16:9` layout (no hardcoded presets); the first edit in another aspect ratio forks and saves that ratio's own profile, leaving the others untouched.
- Safe-Wrapper: `forkAspectProfileOnEdit()` in `web/flex_tree.js`

### SET-04: Close button hides to system tray by default
- Applies-To: server/state_store.mjs, src-tauri/src/lib.rs, web/app.js, web/settings_modal.js
- Guard: settings:close-to-tray-default-on
- Rule: `settings.closeToTray` defaults to `true` in the store, the shell (`unwrap_or(true)`) and the web UI (read as `!== false`, never `=== true`), so the window's × button (close) hides Royal-Swarm to the system tray while the tray / menu **Exit** fully quits; there is no one-time migration that forces existing installs off — only the user's own Settings toggle turns it off, and that choice is always kept.

### SET-06: The custom voice models folder is machine-local, validated, busy-locked and never silently falls back to C:
- Applies-To: server/voice_models.mjs, server/voice.mjs, server/index.mjs, server/backup_sync.mjs, web/settings_modal.js, web/storage_panel.js
- Guard: settings:voice-models-dir-safe
- Rule: A custom offline voice models folder is stored ONLY in the machine-local `<dataDir>/machine_local.json` (`MACHINE_LOCAL_FILE`, listed in `BACKUP_MACHINE_LOCAL`, so it is never exported or restored) and projected into `GET /api/voice/models` (`modelsDir: { dir, state: "default" | "ok" | "missing" | "unwritable" }`) and Settings › Storage & Cleanup (linked from Settings › Voice). `createModelManager({ modelsDir })` takes ONE getter (`() => resolveModelsDir()`) shared with the Sherpa `runtimeDir` thunk. A `"missing"` / `"unwritable"` folder BLOCKS new downloads with `MODELS_DIR_UNAVAILABLE_ERROR` ("Models folder unavailable — reconnect drive or reset to default"), at click time and again when a queued job starts — never a silent download onto C:. `POST /api/voice/models/dir { path, migrate = true }` (or `{ reset: true }`) goes through `validateModelsDirPath()` (rejects UNC, drive roots, `%WINDIR%`, the install folder, anything inside `<dataDir>`, `..` traversal and any junction / symlink component), is serialized by `modelsDirSwitching`, answers 409 while a download / extraction (`voiceModels.busy()`) or Sherpa TTS / STT call (`voice.sherpaBusy()`) runs, and stops the Sherpa worker first (Windows DLL locks). `switchModelsDir()` adopts only models whose real files validate (`validateInstalledModel()`, never a marker alone); with `migrate` it copies each installed catalog subfolder into `<dest>/<id>.hmd-migrating`, verifies file counts and sizes, renames it into place, commits `machine_local.json` durably, and ONLY THEN removes the known owned catalog subfolders (`MODEL_SUBFOLDERS`) from the old folder; "Switch only" leaves the old folder untouched. Unrelated files in either folder are never touched.
- Safe-Wrapper: `validateModelsDirPath()` + `switchModelsDir()` in `server/voice_models.mjs`

### SET-07: A click on a chat picture opens it full-window
- Applies-To: web/link_click.js, web/app.js, server/state_store.mjs
- Guard: local_image:image-click-lightbox
- Rule: `LINK_CLICK_DEFAULTS.image` is `"lightbox"`. The Side Panel default of v2.3 was written into saved settings, so v2.8.4 moves a saved `"side_panel"` to the viewer once, judged on the raw saved value before defaults are merged; `settings.linkClickLightboxV284` is stamped on every start, fresh installs included, and saved, so a Side Panel the user picks afterwards stays. The marker lives inside `settings` (works in SQLite and JSON storage) and is never counted as a repair (DAT-10). A picture that is missing or blocked closes `#lightbox` and shows an error toast.
- Safe-Wrapper: `linkClickAction()` in `web/link_click.js`

### SET-05: Provider labels and colors have a single source
- Applies-To: server/providers_meta.mjs, server/appearance.mjs, server/discovery.mjs, server/index.mjs, web/api.js, web/customizer.js, web/app.js
- Guard: settings:provider-table-single-source
- Rule: Provider display labels and colors live only in `server/providers_meta.mjs`; `server/appearance.mjs` and `server/discovery.mjs` import it, `GET /api/state` ships it as `providerMeta`, and `web/api.js` / `web/customizer.js` fill their live maps through `setProviderMeta()` — never a second hardcoded color or name map that can drift.
- Safe-Wrapper: `providerMetaPayload()` in `server/providers_meta.mjs` + `setProviderMeta()` in `web/api.js`

---

## Mechanism: Workers

### WRK-01: Prompts travel over stdin, never argv
- Applies-To: server/subprocess.mjs, server/runners.mjs
- Guard: workers:prompt-stdin-only
- Rule: Prompts and other free text reach CLIs through stdin; `cmdQuote()` rejects shell metacharacters and newlines for `.cmd` shim arguments.
- Safe-Wrapper: `cmdQuote()` in `server/subprocess.mjs`

### WRK-02: Coding bees receive their matching design rules
- Applies-To: server/orchestrator.mjs, server/design_rules.mjs
- Guard: workers:design-rules-injected
- Rule: Every code/fix/build/test bee brief includes `resolveDesignRulesForTask()` output: only the rules whose `Applies-To` or mechanism keywords match its files and task, with a compact pointer when nothing matches.

### WRK-03: Fix bees leave regression protection
- Applies-To: server/orchestrator.mjs, server/design_rules.mjs, server/wave_planner.mjs
- Guard: workers:fix-guard-gate
- Rule: When a `fix` bee finishes in a project with `docs/DESIGN_RULES.md`, the completion audit flags it unless it changed `docs/DESIGN_RULES.md` or `tests/guards/`, or gave `NO_NEW_GUARD_REASON: <why>`.

### WRK-04: Every automatic rule has a registered guard
- Applies-To: docs/DESIGN_RULES.md, tests/guards/**
- Guard: doc_sync:rules-have-guards
- Rule: Each non-`MANUAL` rule's `Guard:` id is registered in a `tests/guards/<stem>.guard.mjs` `guardMeta.rules` list whose file stem matches the id prefix.

### WRK-05: Every guard check is documented
- Applies-To: docs/DESIGN_RULES.md, tests/guards/**
- Guard: doc_sync:checks-documented
- Rule: Every check id a guard module registers appears as a `Guard:` line in this document (no orphan checks).

### WRK-06: MANUAL rules stay capped at 5
- Applies-To: docs/DESIGN_RULES.md
- Guard: doc_sync:manual-cap
- Rule: At most 5 rules project-wide may use `Guard: MANUAL`; anything checkable gets a real guard.

### WRK-07: Rules follow the shared contract format
- Applies-To: docs/DESIGN_RULES.md
- Guard: doc_sync:contract-format
- Rule: Every rule sits under a `## Mechanism:` section with a unique `### <RULE-ID>: <Title>` heading and non-empty `Applies-To:`, `Guard:` and `Rule:` lines. An optional `Exceptions:` line lists predicate ids of `PREDICATES` in `server/methods.mjs`, separated by `;`, each with its meaning in brackets; WRK-23 and MTH-01 to MTH-08 must have one.

### WRK-08: Pre-ship checklist
- Applies-To: src-tauri/**, web/**, server/**, scripts/**
- Guard: MANUAL
- Rule: Before shipping a release, not after every edit: answer the GPU-00 gate, run `node scripts/run_guards.mjs`, `node --test tests/v131_gpu_design_rules.test.mjs`, `cargo test` in `src-tauri/` (0 warnings; when `src-tauri/` changed, and always before a release), `node scripts/check.mjs` and `node scripts/tdz_audit.mjs`, and never commit personal usernames, local user paths or private repository names into this public repo.

### WRK-09: Check, build, CI and release gates run the guards first
- Applies-To: scripts/run_guards.mjs, scripts/check.mjs, scripts/test_tiers.mjs, scripts/publish_release.mjs, package.json, src-tauri/tauri.conf.json, .github/workflows/**
- Guard: gates:run-guards-wired
- Rule: Local checks (`scripts/check.mjs`), npm test/build scripts, Tauri `beforeBuildCommand`, GitHub CI workflows, and the publish path of `scripts/publish_release.mjs` all run `node scripts/run_guards.mjs` first (via `runGuardsGate()` in Node scripts) and stop on a non-zero exit so regressions are physically blocked before shipping. v2.4.5: `npm test` (`package.json` `scripts.test`) stays the ONE registry of every suite; the `test:fast` / `test:integration` / `test:browser` scripts run `node scripts/test_tiers.mjs <tier>`, which fails on any `tests/*.test.mjs` missing from `scripts.test` (`registrationProblems()`), gates on `runGuardsGate()` before `node --test`, splits the registered list into disjoint tiers (guard suites pinned to `fast`; suites that start real HTTP / peer-sync / remote-gateway listeners — `create*Server()`, `.listen()` — are `integration`) and runs the headless Chrome tier with `--test-concurrency=1`. `npm run test:all` (`test_tiers.mjs all`) is the full-suite runner: one guard gate, then every tier through `spawnSync()` argument arrays (never a shell, so no `cmd.exe` 8,191-character limit).
- Safe-Wrapper: `runGuardsGate()` in `scripts/run_guards.mjs` + `tierFiles()` / `registrationProblems()` in `scripts/test_tiers.mjs`

### WRK-10: Worktrees are removed only through the non-empty guard
- Applies-To: server/git_worktrees.mjs, server/orchestrator.mjs
- Guard: workers:safe-worktree-remove
- Rule: Automatic cleanup in `server/orchestrator.mjs` removes worktrees only through `worktrees.removeSafe()`, which inspects `diffStat()` first and refuses to remove non-empty or uninspectable worktrees unless `forceDiscard: true` is explicitly passed.
- Safe-Wrapper: `worktrees.removeSafe()` in `server/git_worktrees.mjs`

### WRK-11: Writable runs never silently fall back to unisolated main writes
- Applies-To: server/orchestrator.mjs
- Guard: workers:no-unsafe-main-fallback
- Rule: When an isolated worktree is required (or a retry resets its worktree) and `worktrees.create()` fails, refuse falling back to `worktree = null` writing straight into the main project folder; writable Direct runs also acquire `activeProjectWrites` to serialize against concurrent main-folder writers.

### WRK-12: Whole-plan Start Work auto-advances only behind explicit safety gates
- Applies-To: server/orchestrator.mjs, server/index.mjs, server/state_store.mjs, web/app.js
- Guard: workers:plan-run-gated
- Rule: The Start button and the Start Work timer both go through ONE entry point (`POST /api/planned/start-run` → `startPlanRun()` → `orchestrator.startPlanRun()`) with ONE shared wave prompt (`planRunPrompt()`); one persisted per-project `planRun` record lives in the state store. Auto-advance happens only in the orchestrator's turn-exit hook (`planTurnExit()` → `advancePlanRun()` from the `handleMessage` / `decide` `finally`) and only when the protocol is Normal / Full Tilt, the turn ended cleanly (not stopped, not an error), no plan approval / question / permission card waits (never auto-approved), the thread is not quota-paused and no update hold is active. It stops after `PLAN_RUN_MAX_ZERO_PASSES` (2) passes in a row without checklist progress or `PLAN_RUN_MAX_ATTEMPTS` (3) attempts on one wave; Wind Down parks it (Start resumes), End Now and an explicit chat Stop clear it, an error turn stops it with a notice, Start armed behind a card or an unrelated busy turn records `attemptsOnWave: 0` so that turn's exit dispatches pass #1 cleanly (`firstPass`, never a burned attempt and never stopped by the unrelated turn's error), denying a permission card reconciles the run through `reconcilePlanRunAfterDenial()` (once no card is left it becomes `stopped` with a "permission denied … click Start to continue" reason and a chat notice, never wedged in `waiting`), and an app restart loads every armed run as `paused_on_restart` (`active: false`) so no bee is ever spawned on boot.
- Safe-Wrapper: `orchestrator.startPlanRun()` + `planRunPrompt()` in `server/orchestrator.mjs`

### WRK-13: Routing follows Model Controls order
- Applies-To: server/router.mjs, server/orchestrator.mjs, server/grammar.mjs
- Guard: workers:router-order-only
- Rule: Automatic routing in `server/router.mjs` picks the FIRST capable, eligible, non-SAVE seat with headroom in the user's Model Controls drag order: `groupOf()` never demotes a BURN / NORMAL seat on the weekly pace line (`weeklyDelta`), and `pickForTask()` never re-orders `CHEAP_TASKS` (read / research / summarize / boilerplate) through a local → budget → pool tier cascade. Only these may move a pick: the SAVE lock, exhausted caps (98 % hard cap, 85 % Claude 5h worker reserve), capability matching (`SPECIALIZED_TASKS`), the consumer `claude.exe` concurrency-full spill to the next seat, the opt-in `preferSafePoolsForLoops` loop bias, and manual `/g /o /a /f /n /q` overrides. v2.8.4: an `image_gen` task whose image seat is missing, busy or cooling down (HST-12) goes to the first writable seat in this order while the generator on this PC is ready (WRK-25), because any bee can use its helper CLI. v2.6.0: one narrow exception, for Hive Studio Department Leads only: `pickLead()` in `server/router.mjs` prefers a seat on a different quota pool than the active Queen, then follows the same drag order (HST-08). v2.8.0: second exception, Studio only and switchable with `settings.specialtyRouting`: a department's Lead and bees try the seats of its specialty first, under the same SAVE, cap and concurrency rules, then this order (HST-11). Work without a department never has a specialty. `queenOnly` (Fable) is never reached by drag order: a bee runs on it only when its task names it (`provider: "fable"` from the Queen or a Lead, `/f`), never by a specialty, and it stops at the 85 % Claude 5h worker reserve like every other Claude seat. A bee's `review` / `plan` / `queen` task is routed as `code` (`beeTaskType()`), because the Queen's own route skips the protocol gate and uses the 98 % cap. v2.12.2: a `read` / `audit` / research item that names a seat goes to that seat, for the Queen, a Lead and a Studio job alike; the Scout slot serves scout items without a named seat, and a `scout` that names Fable. When a seat the Queen named is not free, the bee's card says which seat took over and why (`seatNote`); a seat a Department Lead named is never replaced (HST-18).

### WRK-14: Saved workflows run and schedule through the existing engines only
- Applies-To: server/workflows.mjs, server/scheduler.mjs, server/v2_routes.mjs, server/index.mjs, web/v2_options_panel.js
- Guard: workers:workflows-one-engine
- Rule: `POST /api/v2/workflows/:id/run` goes through `executeWorkflowRun()`, which records the run in `workflow_runs.json` (idempotent `beginRun()`), then submits every expanded step IN ORDER through the orchestrator's normal `submitMessage()` path (protocol, SAVE, permission cards and guards apply as for typed chat); a run settles `done` only when its thread is idle with an empty queue (`failed` on timeout / app restart). Workflow schedules are ordinary `server/scheduler.mjs` tasks carrying `workflowId` (run via the injected `runWorkflow` hook, listed in the Scheduled panel) — `server/workflows.mjs` owns no timer and nothing calls `dueWorkflows()`, so there is exactly one scheduler daemon.
- Safe-Wrapper: `executeWorkflowRun()` in `server/workflows.mjs` + `runWorkflow` in `createScheduler()`

### WRK-15: /batch dispatches only after an explicit preview approval
- Applies-To: web/app.js, web/composer_menu.js, server/orchestrator.mjs, server/index.mjs, server/v2_routes.mjs
- Guard: workers:batch-preview-gated
- Rule: Sending `/batch …` from the chat box first calls `POST /api/v2/batch/preview` (plans only, `executed: false`) and shows the in-flow Batch Preview card (sub-tasks, predicted providers, Run Batch / Cancel); only Run Batch re-sends the unchanged text with `batchApproved: true`. `server/index.mjs` forwards `batchApproved` only for text that starts with `/batch`, and the orchestrator fans a batch out only in Turbo or when `options.batchApproved === true` in a non-read-only chat.
- Safe-Wrapper: `openBatchPreview()` in `web/app.js` + `batchPreviewCardHtml()` in `web/composer_menu.js`

### WRK-16: One-click worktree previews run only validated allowlisted commands
- Applies-To: server/worktree_preview.mjs, server/v2_routes.mjs, web/app.js
- Guard: workers:preview-allowlisted
- Rule: The Diffs panel Preview button sends no command: `detectPreviewCommand()` picks the worktree's own `npm run dev|start|preview|serve` script (`PREVIEW_SCRIPT_NAMES`) and only returns it when `validatePreviewCommand()` passes; `POST /api/v2/previews/start` re-validates the final `cmd` / `args` before `spawnHidden()`, rejects UNC / non-existent folders, and every preview is stopped by Stop, `previews.stopAll()` on `v2.close()`, or its own exit.
- Safe-Wrapper: `detectPreviewCommand()` + `validatePreviewCommand()` in `server/worktree_preview.mjs`

### WRK-17: Agy runs use stream-json and threads keep warm Queen sessions
- Applies-To: server/runners.mjs, server/context_meter.mjs, server/orchestrator.mjs
- Guard: workers:agy-stream-json-and-warm-session
- Rule: `buildAgyArgs()` passes `--input-format stream-json --output-format stream-json` (never `--input-format text`, whose ~64 KB scanner cut off the trailing user message) and the agy run writes exactly one NDJSON user event on stdin (`agyStdinLine()`: `{"event":"user","message":{"role":"user","content":<prompt>}}` + newline), so `CLI_PROMPT_MAX_BYTES.agy` stays >= 180 KB (256 KB). v2.8.0: a read-only run also passes `--mode plan` (agy itself then refuses file writes while its read tools work) next to `AGY_READONLY_SETTINGS`; a writable run never does, and only `provider.agyPlanMode === true` adds it: a build whose `--help` does not list `plan` as a value of `--mode` itself, or whose probe failed, keeps the old arguments, because an older build exits on the unknown value. A failed probe is asked again after `AGY_PLAN_RETRY_MS`. `runQueenUnlocked()` routes every fast turn through `preferWarmQueenTier()`: a thread whose latest Queen reply came from a warm resumed Deep Queen session stays on it instead of cold-switching to a Fast Coordinator with no warm session there (a brand-new thread, or one already warm on the coordinator, keeps the fast tier). `buildQueenContext()` never drops the newest `RECENT_TURNS_KEPT` turns while static boilerplate stays: when the byte cap is tight it first trims the thread index, then skill summaries, before packing history.
- Safe-Wrapper: `agyStdinLine()` in `server/runners.mjs` + `preferWarmQueenTier()` in `server/orchestrator.mjs`

### WRK-18: Test fixtures use placeholder repository owners
- Applies-To: tests/**
- Guard: workers:fixture-repo-owners
- Rule: Every `github.com/<owner>/` URL in `tests/**` uses only an explicit placeholder owner in `FIXTURE_REPO_OWNERS` (`your-org`, `example`, `other`, `k2-fsa`) or the exact public release path in `FIXTURE_UPSTREAM_RELEASES` (the picture upscaler, MED-07), so no real personal or private repository owner name can ever be committed into public test suites.
- Safe-Wrapper: `FIXTURE_REPO_OWNERS` in `tests/guards/workers.guard.mjs`

### WRK-19: Deep Queen is customizable and Queen/Coordinator fallbacks prefer native CLI runners over tool-less agy
- Applies-To: server/router.mjs, server/orchestrator.mjs, server/setup_defaults.mjs, server/model_updater.mjs, server/state_store.mjs, web/settings_modal.js, web/bees_panel.js, web/app.js
- Guard: workers:queen-slot-and-native-fallback
- Rule: `TASK_MODEL_SLOTS` exposes `"queen"` alongside `"scout"` and `"coordinator"` so the Deep Queen model and effort (`settings.taskModels.queen`, default Opus 5.6 High) are customizable in Settings › Routing (`data-queen-model`, `data-queen-effort`, `data-queen-reset`) and forwarded through `orchestrator.mjs` (`pickForTask("queen", st, { queenSlot: this.queenSlot() })`, honoring `pick.model`, `pick.effort`, and explicit `null` as `NO_EFFORT`). Selecting Fable 5.2 routes strictly through `providers.fable` and never falls through onto `providers.claude` when `fable` is SAVE or capped; `blockedModels` from `applyModelOverlay()` prevents forcing `claude-opus-5-6` on `claude.exe < 2.1.340`. When a Deep Queen slot is SAVE, capped or unavailable, `pickQueen()` / `pickForTask("queen")` fallback tries native tool-capable CLI seats (`claude` -> `fable` -> `codex` -> other non-`agy` review seats) BEFORE falling back to headless tool-less `agy` (`gclaude` / `gemini`) as a warned last resort (`pick.warning` surfaced in `tierInfo.reason` and `out.warning`). `pickCoordinator()` spillover skips `isToollessQueenRunner()` seats (`agy`) while any native Queen-capable seat is alive, allowing warned `agy` Medium spillover only on Google-only / all-native-exhausted setups. `preferWarmQueenTier()` short-circuits `fastRunner === "claude" && deepRunner === "claude"` so default Sonnet routine turns work while cross-CLI WRK-17 warmth stays intact. Dispatched `review` and `plan` tasks and worker drag-order routing (WRK-13) remain unchanged.
- Safe-Wrapper: `pickQueen()` + `isToollessQueenRunner()` in `server/router.mjs` + `queenSlot()` in `server/orchestrator.mjs`

### WRK-20: GitHub README screenshots stay synced with feature releases
- Applies-To: README.md, docs/screenshots/**, scripts/publish_release.mjs, scripts/readme_gallery.mjs, scripts/v250_gallery_screenshots.mjs
- Guard: gates:release-readme-gallery
- Rule: Every `docs/screenshots/*` image referenced in `README.md` must exist on disk, `README.md` must have a section whose heading names the current `package.json` `vMAJOR.MINOR` series and that itself holds at least one existing screenshot (`hasSeriesShowcase()`; a mention elsewhere or an older section's picture does not count, and `### New in v2.7` also covers `v2.7.1`), and `scripts/publish_release.mjs` must run `readmeGalleryPreflight()` before publishing so no stable release can ship with stale GitHub screenshots or broken gallery links.
- Safe-Wrapper: `readmeGalleryPreflight()` in `scripts/publish_release.mjs` + `hasSeriesShowcase()` in `scripts/readme_gallery.mjs`

### WRK-21: Approving a permission never sends a running request twice
- Applies-To: server/orchestrator.mjs
- Guard: workers:permission-grant-only
- Rule: A card's retry payload re-sends the user's request only when that turn started nothing. As soon as a turn dispatches bees, starts a Studio job or any bee of its batch ran, its cards are offered with `noResend()` (web flags only, no text), so Allow just opens the gate: `retried: false` and an empty message queue. "Allow once" for web search then covers the next message (`webOnce`), and a plan run that waited on the card continues. Turns that dispatched nothing (web off, folder, protocol, read-only) keep the retry. Request Review keeps the retry until the plan is approved: `decideTurn()` then calls `grantOnly()`, which strips the text from that request's open cards and removes its already queued retry, matched by the exact text so no other request or user message is touched (an "Allow once" for web search moves to `webOnce`). A rejected plan, or an approved Studio job that did not start, keeps the retry.
- Safe-Wrapper: `noResend()` + `grantOnly()` + `offerPermissions()` / `respondPermission()` in `server/orchestrator.mjs`

### WRK-22: The thinking indicator lives exactly as long as Queen Bee's own run
- Applies-To: server/orchestrator.mjs, server/runners.mjs, web/app.js
- Guard: workers:queen-idle-clears-thinking
- Rule: When her part is over but the turn is not (bees take over, a failure review ends while siblings run, a Studio review ends), the server emits the `orchestrator` phase `queen_idle` through `queenIdle()`, and only when no Queen / Direct run of that chat is live. The UI clears the indicator on `done`, on `queen_idle` and when the thread stops being busy; only a new `start` / `queen` / `review` / `direct` event brings it back. A CLI that streams lines without an event of their own (agy tool progress) still counts as alive: `startRun()` sends at most one `alive` event per `ALIVE_EVENT_MS`.
- Safe-Wrapper: `queenIdle()` in `server/orchestrator.mjs` + `clearThinking()` in `web/app.js`

### WRK-23: Bees never pop up windows: engines, tools and browsers run headless
- Applies-To: server/headless_rules.mjs, server/orchestrator.mjs, server/studio.mjs, server/hill_verify.mjs, server/godot_capture.mjs
- Guard: workers:headless-no-popups
- Rule: The user works on the same PC, so every prompt that can start a program carries the No pop-ups rule from `server/headless_rules.mjs`, the only place its text lives: `NO_POPUP_RULES` in `launchWorker()`, in a fresh `runSteered()` relaunch (a resumed one gets `NO_POPUP_REMINDER`), in a fresh `directPrompt()` (Direct model chat and smart capability routing; a resumed session gets only the new message), in the Studio `workerPrompt()` and `leadFrame()` and in the Honey Climb and Ever-Buzz bee prompts; `LEAD_NO_POPUP_RULE` in `leadPlan()`, which also covers Honey Climb / Ever-Buzz check commands; `QUEEN_NO_POPUP_RULE` in `QUEEN_FORMAT`, which is sent on every turn. It names the switches for Godot, Unreal, Unity, Blender and browsers, and allows a visible window only when the user explicitly asks to launch, play or preview, or approves a headed test. Ask-first exception: when a test or GPU screenshot genuinely cannot be verified headless or needs the user's eyes or hands, a bee uses an offscreen backend or stops and asks ("Is it okay to launch a headed window for this next test?" plus what to check), Queen asks with `USER_QUESTIONS`, and the window opens only after approval. `validateVerifierCommand()` accepts Godot's bare headless switch for a Godot program only; hidden browsers stay refused. A new prompt builder for a bee must include it. The module is text only: no imports, no process. Capture carve-out: a proof picture the SERVER takes needs a real renderer, so `validateCaptureCommand()` refuses every switch that turns it off (`nonRenderingSwitch()`: the headless, NullRHI and nographics switches and dummy drivers) on top of everything `validateVerifierCommand()` refuses, shells and browsers included. It never applies to a bee's own commands.
- Safe-Wrapper: `NO_POPUP_RULES` in `server/headless_rules.mjs`
- Exceptions: `capture_ladder_rung` (the server's own proof capture with a real renderer); `approved_playtest` (a visible window the user asked for or approved)

### WRK-24: A bee that works goes on, every other run ends: one kill, one retry
- Applies-To: server/run_watch.mjs, server/runners.mjs, server/account_pool.mjs, server/state_store.mjs, server/orchestrator.mjs, server/studio.mjs, server/headless_rules.mjs, web/settings_modal.js
- Guard: workers:run-watchdogs
- Rule: No fixed time ends a bee that does real work: `workerMaxSec` is 0 (off) unless the user sets it. The watchdogs of a run are independent and the first one wins: silence (`workerStallSec` / `queenStallSec`, any output resets it, `stallKind: "silence"`, `timedOut: false`), the passive-poll streak (`"poll"`), the activity check (`"no_progress"`) and the hard ceiling (`"deadline"`); all but silence set BOTH `stalled: true` and `timedOut: true`. The activity check looks at every worker-type run each `ACTIVITY_CHECK_SEC` (10 minutes, awake time; never at Queen, Lead, council or Direct chat). `createActivityTracker()` counts from the raw events of every CLI that has them (Claude, Codex, agy, Cursor and Grok Build; a CLI that moves from plain text to events gets a reader here in the same change) only finished work that brought something new: changed files, commands with an answer not seen before, new output of a running command, web lookups, pictures and other media, reads. Text, thinking, plans, waiting, a step repeated with the same answer and a refused edit never count; a large file that Claude is still writing does, and so does a picture this app renders for the bee. When nothing counted but a command is open, a CPU / disk probe of the process tree decides, for at most `MAX_BUSY_CHECKS` checks in a row. A CLI without events and a local model are judged by lines they never printed before. Each check is one plain sentence on the bee's card, in its live feed and in the Queen's bee list, and is no sign of life itself. The first empty check only warns, the second in a row ends the run with the facts. No text claims a hang that nobody saw: a ceiling says that a time limit from Options was reached. A saved 1800 (the old default) is switched off once, every other number stays. Output alone never proves progress: `createPollClassifier()` reads the raw CLI events before the parser drops repeated steps, and only another tool, command output never seen before, a finished command or the result calls `markProgress()`. Looking at or waiting for a running command (`manage_task` status, `schedule`, `command_status`, `BashOutput`, `wait`, a pure `sleep`, also inside a quoted shell call or a Codex `mcp_tool_call`) calls `markPoll()` when its answer brought nothing new, and so does an unchanged `ACTIVE` update; the start of such a look does neither, because its answer may arrive in the next chunk. A shell loop that only sleeps and looks is such a look too (`isPollLoop()`: every statement must be on its short list of commands that change nothing; any other command, a written file or a value that runs something makes it real work). Clocks and elapsed-time counters in its output are not news. Text, thinking and Claude's `stream_event` deltas and pings do neither. The ceiling is `workerMaxSec` (twice that for a heavy bee) or `queenMaxSec` for the roles queen, lead and council, chosen by `runCeilingMs()`; Direct chat has neither a ceiling nor a polling limit, and `spawnTracked()` defaults to none so a caller with its own timeout inherits nothing. Poll and ceiling count awake time with `createAwakeClock()` (as does the activity check; never a raw `setTimeout` or `Date.now() - startedAt`; a gap longer than `sleepGap()` counts for nothing), from the real spawn or request, never from the queue. Every watchdog kill goes through `terminateRun()`, which claims the run synchronously, and a result, an exit and the user's Stop cancel all watchdogs; the tree is gone before the run settles. `treeKiller()` waits for the real `exit` (an `error` event of a started process is a failed kill, not an exit), tries twice and then settles with `killConfirmed: false`. A local model run aborts only its own request. `DEFAULT_SAFETY` exists in `server/runners.mjs` and `server/state_store.mjs` and both copies stay identical. `classifyWorkerFailure()` answers `"timeout"` before anything else: one corrective retry on the SAME provider with `hungRunFeedback()`, never a failover however that retry ends, never a sign-in prompt, a quota rest or a third Studio attempt (`STUDIO_TIMEOUT_ATTEMPTS`). A stalled or timed-out Lead's partial text is never read as a plan or report and never enters the department history. `lastTool` holds a command's first line without secret values or a file path, never other arguments. `NO_POPUP_RULES` tells every bee to cap the loops in its scripts. A Grok account sets `GROK_CONFIG_DIR` and `GROK_HOME` together (`accountEnvNames()`), because Grok versions differ in the name they read. Codex changes count once per item id and only when they succeeded, background commands are followed one by one, and Grok's parallel calls stay open until their own last update.
- Safe-Wrapper: `terminateRun()` in `server/runners.mjs` + `createPollClassifier()` + `createActivityTracker()` + `createActivityMonitor()` + `runCeilingMs()` in `server/run_watch.mjs`

### WRK-25: The local image generator is one validated program, one picture at a time
- Applies-To: server/local_image.mjs, server/index.mjs, server/orchestrator.mjs, server/router.mjs, server/capabilities.mjs, server/project_wizard.mjs, server/storage_hygiene.mjs, web/local_image_panel.js
- Guard: local_image:one-gpu-broker
- Rule: Only `createLocalImageService()` in `server/local_image.mjs` starts stable-diffusion.cpp, and `server/index.mjs` makes exactly one of it. The program is never started to find out whether it works: `validateInstall()` reads `config.json` (unknown fields are ignored) and looks at the four files it names. Each is a regular file whose real path lies inside the install folder; network, device, `..` and second-colon paths are refused from their text alone; an install inside a project, worktree or attachments folder is refused, because a bee could swap the program; the file name must be in `SD_CLI_BASENAMES`, never a `.bat` / `.cmd`. The folder is machine-local (`machine_local.json` `localImageGenDir`, like SET-06) and no personal path is in the source: `installCandidates()` tries well-known folder names only on drives that already hold a project, plus C:. An install found that way is only shown (`found`): it is used after the user presses Save, because anybody may be able to write to a drive's root. sd-cli reads `<lora:...>`, `<image:...>` and similar text inside a prompt as an order to load that file, so `cleanPrompt()` refuses more than 16,000 characters before it reads them, removes every such form in a bounded number of passes and then every `<` if one is still left; `buildSdArgs()` adds only clamped numbers and paths made by the server. Reference pictures arrive as bytes, are checked by their magic bytes and get staged as `attachments/limg_stage_<id>/ref_N`; the staging folder goes in `finally`. One picture renders at a time (queue of 8). It starts through `spawnHidden(..., { reapTree: true })` with a 16 KB output tail (never `execFile`, whose buffer the progress bar overflows) and ends by its time limit, Stop, a revoked token, an update hold or END NOW; the GPU is free only after the old process is confirmed gone. Heavy bees and local models count a running picture as heavy work and the other way round, but the asking bee's own heavy slot never blocks its picture. WIND DOWN, END NOW, an update hold and the Settings switch are asked on arrival, when a picture's turn comes and right before the program starts, so WIND DOWN lets only the picture that is being painted finish; while END NOW still tears things down (`endingNow`) nothing is admitted, whatever the protocol says by then. A hardware guard that throws or gives no clear answer is a no (`hardware_unavailable`), never a yes. While a bee waits, `noteRunProgress()` restarts its silence and poll watchdogs (WRK-24); its time limit is not moved. A paid image API never steps in for a free generator that failed, is busy, is switched off or rests: a chat shows the picker, the Guided Creator answers `paid_confirm` and its page asks. It is used without a question only when no free generator is set up, or when the page or the user named it. Under `node --test` no host folder is looked at and nothing real is started: tests inject `spawnImpl` and use temp folders.
- Safe-Wrapper: `createLocalImageService()` + `validateInstall()` + `buildSdArgs()` in `server/local_image.mjs`

### WRK-26: A bee's image token opens one route for one run
- Applies-To: server/local_image.mjs, server/local_image_cli.mjs, server/runners.mjs, server/index.mjs, server/orchestrator.mjs, server/studio.mjs
- Guard: local_image:bee-token-isolated
- Rule: Bees reach the generator only through `server/local_image_cli.mjs` and a 256-bit token that lives in memory (24 pictures, one at a time). `startRun()` mints it for a writable run with a worker id, never for a read-only one, passes only `HIVEMIND_IMAGE_*` names, and revokes it next to the browser token (BRW-04) when the run ends or fails to start; revoking also ends the picture that bee waits for. The token is checked again after the request body arrived (up to 40 MB) and once more in the step that starts the picture; the connection is watched from before the body is read. Tokens of all running and the last 200 ended bees are scrubbed like keys (two sets, so many ended ones never push out a live one), and `HIVEMIND_IMAGE_*` of an outer bee is never inherited. `x-hivemind-local-image-token` is valid on `POST /api/tools/local-image` and answers 401 everywhere else, and that route takes nothing else, not even `HIVEMIND_ACCESS_TOKEN`. The request holds a prompt, picture bytes and numbers; a path in it is never read. The CLI runs with the bee's own file permissions, reads `--ref` and writes `--output` itself, and talks to a loopback address only. `localImageCliHint()` is added only to writable runs while the generator is ready.
- Safe-Wrapper: `mintRunImageEnv()` in `server/runners.mjs` + `authenticate()` / `generateForToken()` in `server/local_image.mjs`

### WRK-27: Question boxes wait in line and never touch what the user types
- Applies-To: web/app.js, web/render_utils.js, server/orchestrator.mjs
- Guard: workers:question-queue
- Rule: The oldest open question keeps the box above the chat; newer ones only raise the "+N queued" counter in place. While the focus is inside the box and its card did not change, no redraw replaces it, not even a forced one. The cursor and typed text belong to one card and never move into another, input is ignored when the box still shows an older card, and a settled card never comes back from a late event or snapshot. The same holds for a changed answer: `resolvedAt` rises with every change, and the page keeps the card state with the higher `choiceRevision()`. A new question does not close a "Change answer" box, and the server accepts that change while only open cards follow. On the server an answer or permission retry goes ahead of ordinary messages and of work that resumes after an update, but behind earlier clicks (`queueCardReply()`, `queueBehindCardReplies()`), and another open card never holds it back. A question that is open, whose answer still waits in the queue, or that stands twice in one reply gets no second card, and every Queen prompt names the open ones (`openQuestions()`) in one line of at most `OPEN_QUESTIONS_MAX_BYTES`, so she does not ask them again.
- Safe-Wrapper: `renderChoiceDockFor()` + `shownChoice()` in `web/app.js`, `queueCardReply()` + `offerQuestions()` in `server/orchestrator.mjs`

### WRK-28: The GitHub page stays plain text, without emoji or icon characters
- Applies-To: README.md, CHANGELOG.md, docs/GITHUB_PAGE_GUIDE.md, scripts/plain_text_check.mjs, scripts/publish_release.mjs
- Guard: gates:github-page-plain-text
- Rule: `README.md`, `CHANGELOG.md`, `docs/GITHUB_PAGE_GUIDE.md`, release titles and release notes hold no emoji, pictograph, dingbat, shape or icon character, no private-use character, no emoji shortcode or HTML entity that GitHub turns into one (named entities work from an allowlist of print signs), and no unreadable bytes. Normal print signs stay allowed: dashes, middle dot, bullet, plain left / up / right / down arrows, multiplication sign, copyright, registered and trade mark. `scripts/plain_text_check.mjs` is the only checker. The guard runs it on the three files, and `scripts/publish_release.mjs` runs it through `plainTextPreflight()` on the title, the `--notes-file` text and the same files before any git or GitHub call, also with `--skip-git-check`. Write the name of a button, not its icon. `docs/GITHUB_PAGE_GUIDE.md` describes voice and structure.
- Safe-Wrapper: `plainTextProblems()` in `scripts/plain_text_check.mjs` + `plainTextPreflight()` in `scripts/publish_release.mjs`

---

### WRK-29: A stuck loop stops and asks with one card that works once
- Applies-To: server/stuck_loop.mjs, server/studio.mjs, server/orchestrator.mjs, server/v2_routes.mjs, server/council_service.mjs, web/render_utils.js, docs/WORKFLOW_CONTRACTS.md
- Guard: workers:stuck-loop-card
- Rule: A failed Wax Seal keeps `{ check, signature, tail }` of the real output (no secrets, at most 1,600 characters) on the saved job and never in `/api/state`. Errors are compared without times, paths and numbers. Stuck means: a task used its last try; tries 1 and 2 had the same error and made the same change, and that change is not empty (only then is try 3 with High effort skipped); the same seal failure after the rework or in the project's next job; a confirmed Blind Review finding that survived its fix. Quota, merge conflicts, timeouts, stalls, missing pictures and the user's own stop never count. A bare "exit code 1" is no error to compare, and a seal that could not run clears the last failure. In the project folder `attemptDiffHash()` compares the files right before and right after a try, so an earlier try's leftovers never count as its change; anything unknown keeps try 3. Only the stuck task waits, everything else finishes. When the job is over, at most 3 cards join the WRK-27 line. A card carries a job id and an entry id, never chat text; `respondStudioAction()` claims the click before anything can wait, refuses `change`, free text and a second click, and leaves the card open when nothing could start. The buttons: one read-only investigator that sees the failure and the code but no earlier diagnosis, going on with only the stuck task and what needs it (`requeueStuck()`, never a sibling skipped for another reason), or leaving it. "Ask a Council" (v2.14.0) only opens the start card of a stuck-bug council: the stuck card stays open, the council reads the failed tries with their errors and last tools, and its brief is written on this card (`saveStuckBrief()`), where the next click may use it. A click, 1 to 4 and Enter run a button at once. Nothing starts without the click, the launch limit is never refilled, and the cards stay on the desktop (RMT-01). The brief is written there whole, or refused in words when it is over `COUNCIL_BRIEF_MAX`.
- Safe-Wrapper: `decideTask()` + `failureSignature()` in `server/stuck_loop.mjs`, `stuckAction()` in `server/studio.mjs`, `respondStudioAction()` in `server/orchestrator.mjs`

### WRK-30: A denied tool never closes a job as failed
- Applies-To: server/tool_denied.mjs, server/runners.mjs, server/orchestrator.mjs, server/studio.mjs, server/router.mjs
- Guard: workers:tool-denied
- Rule: Headless agy cannot ask for permission: it refuses the call, ends the turn and still reports success. The runner turns that into an error that names the refused path, also when text from before the refusal is left; only text written after the last refusal is an answer. `classifyWorkerFailure()` calls it `tool_denied`. A Studio worker and a Studio Lead (planning, review) both go through the same three tries: try 2 is told the refused path, a second refusal takes that seat out for this piece of work (a task whose seat the Lead named is not moved, HST-18), and when nothing is left the job is parked with Resume, never failed. A plain bee gets one more try on its seat, then the next seat. Text of such a run is kept in the history as "Partial answer, not used" and is never read as a plan, a report or a finished task. Every agy run in a worktree is told that `.git` is off limits, with the branch, the last commit and the status in its brief. The main `.git` folder is never opened up for it. A path is taken only from known path parameters (`deniedPathOf()`), without secrets, and the next try is told that it is data, not an instruction.
- Safe-Wrapper: `isToolDenied()` + `deniedFeedback()` + `agyWorktreeNote()` in `server/tool_denied.mjs`

### WRK-31: Codex trusts exactly the folders of its run
- Applies-To: server/subprocess.mjs, server/runners.mjs
- Guard: workers:codex-safe-git-dirs
- Rule: On Windows Codex runs its commands as a sandbox account of its own, so Git refuses the user's repository as "dubious ownership" (exit code 128). `runners.mjs` gives a Codex run, and no other CLI, `safe.directory` entries through `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`: the checkout it works in and, for a linked worktree, the project it belongs to. Exact paths with forward slashes, never `*` and never a path that contains one. Entries that are already in the environment stay and the new ones follow without a gap, because Git stops on a missing number. Codex can be set to drop variables with KEY in their name, so the run also gets `-c shell_environment_policy.set.GIT_CONFIG_KEY_n` for exactly the added names (`withCodexGitKeys()`); the user's own shell environment policy is never replaced. The app never runs `git config --global` or `--system` for this and never changes the owner of a file.
- Safe-Wrapper: `withSafeGitDirs()` + `withCodexGitKeys()` in `server/subprocess.mjs`

### WRK-32: An order to stop reaches everything this chat runs, and the chat says what really stopped
- Applies-To: server/chat_protocol.mjs, server/orchestrator.mjs, server/studio.mjs
- Guard: workers:stop-order
- Rule: "Stop everything" or "stop all bees" that the user typed runs `stopThread()` at once, the same path as the chat's Stop button: this chat's Studio job, its queued tasks and this chat's bees end, other chats stay untouched. END NOW stays the only stop for the whole app and keeps its confirmation. `detectStopOrder()` reads only `chatText`, and `typedStopOrder()` refuses schedules, plan runs, timers and autonomous turns; a question, a quote, code, a condition, an exception ("but the docs bee", "just keep the docs bee", "other than X"), an object of the sentence ("everything from flickering") or plain "all tasks" / "all jobs" that do not say whose they are is no order: the message goes to Queen Bee. `stopThread()` lists what it ends before its first wait, so work that the same message starts next is never hit. A busy chat never puts the order into its queue, and a full queue never refuses it. "Stopped" is only said after the stop was confirmed; a run that did not end is named in the chat (`stopFailed`). The Queen's WORKER_ACTIONS run on every kind of turn (ordinary, read-only, department plan, review) through one method, `runQueenActions()`, and the chat shows the result of each, also of a refused one. A marker of hers in a code block, an indented block or a quote is only text (`hideQuotedMarks()`, one list for every section that does something). `runQueenActions()` reads Read-Only from the chat itself; a caller can only add to it. Outside a turn the user started she may stop and steer, but not touch queued messages or undo files, and such a stop is shown as "Stopped by Queen Bee", never as the user's (`stopInfo()`). A new kind of Queen turn must call `runQueenActions()` too. What the same message asks for next starts only after the stop was confirmed; when it was not, it stays in the queue. A turn the user stopped runs none of its remaining actions. A code fence closes only when it is moved in by at most three columns, and a tab counts to the next multiple of four.
- Safe-Wrapper: `detectStopOrder()` in `server/chat_protocol.mjs`, `stopByOrder()` + `runQueenActions()` + `stopInfo()` in `server/orchestrator.mjs`, `hideQuotedMarks()` in `server/wave_planner.mjs`

### WRK-33: A protocol card says what its click does
- Applies-To: web/render_utils.js, web/remote_companion.js, web/v2_options_panel.js, server/chat_protocol.mjs
- Guard: workers:protocol-card-label
- Rule: The button and the result line of a `switch_protocol` card come from the target the server will switch to (`permissionTargetProtocol()`): Full Tilt, Normal (also without a target) or, for the user's own confirmation only, END NOW. A card without a target keeps the protocol the hive really ended up in once it is answered, so it never names a switch that did not happen. The page never writes a fixed protocol name on that button, and no other view (phone, tickets) draws a protocol label of its own.
- Safe-Wrapper: `protocolCard()` in `web/render_utils.js`

### WRK-34: A special job starts with a link, a file or its own command, never with ordinary words
- Applies-To: server/capabilities.mjs, server/router.mjs, server/extensions.mjs, server/index.mjs, web/app.js, web/composer_menu.js
- Guard: workers:explicit-capability-commands
- Rule: `detectCapabilities()` reads only YouTube links, video / audio files and `.pdf` files. Sentences such as "do a code review" or "make an image" go to Queen Bee like any other. Code review, web research, pictures and charts start with `/review`, `/research`, `/image` or `/chart` (`CAPABILITY_COMMANDS`). A command wins over a pinned model for that one message and works with `smartRouting` off; that switch is only for links and files. It uses the saved default, else the only fitting model, else the card, with the SAVE and paid key questions of the card. An effort may stand before or after it. A model shortcut next to it picks that model without a card. A model that cannot do the job, `/queen` next to a command, or a command with nothing after it is refused with one short sentence and nothing is saved. The first command counts, a second one is ordinary text. No model sees the command, the chat bubble keeps it. `RESERVED_SLASH_COMMANDS` in `server/router.mjs` is the only list of names a skill cannot take, and `server/extensions.mjs` reads it. Every place in `web/app.js` that posts to `/message` handles `needsChoice`: the server saved nothing, so the text and files stay until the message really went out. After Cancel, the same message sent again goes straight to Queen Bee.
- Safe-Wrapper: `resolveCapabilityRoute()` in `server/capabilities.mjs`, `parseSlash()` + `capabilityCommandPrompt()` in `server/router.mjs`, `capSendKey()` in `web/app.js`

### WRK-35: Fable always reaches its answer, and no code check starts without the change
- Applies-To: server/orchestrator.mjs, server/runners.mjs, server/council.mjs, server/council_service.mjs
- Guard: workers:council-final-turn
- Rule: A read-only council turn of Fable is capped at `FABLE_TOOL_CAP` tool calls: the budget is written in its prompt and passed as `--max-turns`, and a quarter of its time (at most 10 minutes) is kept back. When the calls or the time are used up, the same session is resumed once with every tool off and the order to answer now. Any other failure is not started again. A seat of a code check, Astra included, never starts unless its prompt holds the complete frozen change (`evidence_required`, `evidence_missing`).
- Safe-Wrapper: `runWithFinalTurn()` in `server/orchestrator.mjs`

### WRK-36: A reader may wait for other readers, and gets their reports whole
- Applies-To: server/wave_planner.mjs, server/orchestrator.mjs
- Guard: bees:reader-reports
- Rule: A read-only bee the Queen sends may name other read-only bees in `needs` (`waitFor` and `dependsOn` mean the same, `rawNeeds()`). It waits before it takes a bee slot and gets their reports in full from `formatReaderReports()`, with control markers made harmless; the 3,000 / 12,000 character digests of the Queen's review never apply here. `planWave()` finds every circle with `circularWaits()` and gives its members a `refusedReason`: they never start and never wait, and everything else in the plan runs. One bee at a time follows `launchOrder()`, so nobody stands in front of the bee it waits for. When a report is missing, because its bee failed, was stopped or never ran, the waiting bee is skipped and names that bee. `reportsTooBig()` measures the finished prompt against the byte cap of the seat that was picked, in `launchWorker()` and in a fresh `runSteered()`, before `fitPromptBytes()` or `clipMiddleBytes()` could shorten it; when it does not fit, the bee is not started and its card says how large the reports are and how much fits. Reports are never cut silently.
- Safe-Wrapper: `waitTargets()` + `circularWaits()` + `formatReaderReports()` in `server/wave_planner.mjs`, `reportsTooBig()` in `server/orchestrator.mjs`

### WRK-37: The chat's web switch decides whether Astra may search
- Applies-To: server/runners.mjs, server/orchestrator.mjs, web/bees_panel.js
- Guard: bees:codex-web-switch
- Rule: Codex searches the web by default, so `buildCodexArgs()` always passes `codexWebArgs()`: `web_search="live"` only when the run was started with web search on (`web === true`), else `web_search="disabled"`, for new and resumed sessions alike. It is a config override for that one run; the user's own config.toml is never written. A run with web search on starts with `CODEX_WEB_NOTE`, which asks for a link next to every fact from outside the project. The bee's record carries `web: true` and its card shows "Web on"; a relaunch on a seat without web search takes the mark away again.
- Safe-Wrapper: `codexWebArgs()` in `server/runners.mjs` + `webTagHtml()` in `web/bees_panel.js`

### WRK-38: A council reads whole reports or stops, and loses no finished answer
- Applies-To: server/council.mjs, server/council_presets.mjs, server/council_evidence.mjs, server/council_service.mjs
- Guard: workers:council-reports-fit
- Rule: `evidenceFit()` refuses evidence that is too big before any seat starts, counted with every report the later rounds will have to read. Before each round every prompt is measured in bytes against that seat's own limit; when one does not fit, no seat of that round starts, the run ends with a plain sentence and the finished rounds stay saved. Seats are asked for shorter reports when room gets tight, but a report is never cut on its way to another seat. The record is saved after every answer, so a crash or a restart loses none of them. Each council has its own time limit per turn (FAC 15, HC 30, QRC 60 minutes), apart from the Queen's. A live update carries only listed progress fields (`progressOf()`), never an answer, a plan or evidence. A Studio job's commit is resolved once per council.
- Safe-Wrapper: `evidenceFit()` + `runCouncil()` in `server/council.mjs`

### WRK-39: Release builds carry no personal path
- Applies-To: scripts/build_release.mjs, scripts/sign_release.mjs, package.json, AGENTS.md
- Guard: gates:release-paths-stripped
- Rule: Rust writes the full path of every source file into the program, so a plain release build publishes the account name of whoever builds it. `npm run release:build` (`scripts/build_release.mjs`) is the one way to build a release: `releaseEnv()` adds `--remap-path-prefix` for the home folder, Cargo, rustup and the repository, all looked up on the PC that builds, never written into a file. It moves the one new setup to `dist/`, signs and verifies it, and ends with `fileLeaks()` over the program, the setup and every source file, and `commitLeaks()` over every commit: one hit fails the build. It looks for the folders of this PC and any other `C:\Users\<name>`, real mail addresses (the free mail services and the builder's own address in every file, any other real address in the sources), keys and tokens (`SECRET_TEXT`; not in `tests/`, which is full of made-up ones) and an author or committer without a GitHub noreply address, as UTF-8 and UTF-16. The packed files inside the setup are not unpacked: they are the sources and the program that are scanned themselves. The Tauri CLI is pinned to the version of the installer template, the same one as in `.github/workflows/release.yml`: another version brings installer pages that need functions the template does not have.
- Safe-Wrapper: `releaseEnv()` + `fileLeaks()` + `commitLeaks()` in `scripts/build_release.mjs`

### WRK-40: A small edit runs the checks of what it changed, and at most 4 proof pictures
- Applies-To: AGENTS.md, server/orchestrator.mjs
- Guard: workers:scoped-verification
- Rule: A routine edit runs the guards and the tests of the files it changed. `AGENTS.md` ties every other check to the part that changed, keeps full suites and test tiers for releases or an explicit request, and never asks anyone to read this whole document. `WORKER_SPEED_RULES` tells every coding bee the same, with at most 4 full-window proof screenshots and only when the task asks for visual proof, never scripts that zoom, crop or build contact sheets. `DELEGATION_RULES` tells the Queen to ask for visual proof only when the change is visible and to reuse pictures a bee already made. WRK-08 is a checklist for a release, not for an edit.
- Safe-Wrapper: `WORKER_SPEED_RULES` in `server/orchestrator.mjs`

### BEE-01: The Bees panel has four bands, and nothing important hides in a folded one
- Applies-To: web/bees_panel.js, web/app.js, web/styles.css, server/state_store.mjs, server/bees_backfill.mjs
- Guard: bees:grouped-panel
- Rule: From top to bottom: Queen Bee of the open chat, which stays outside the scroller and is never the Queen of another chat; Queued Bees of every project, each with its project, department and what it waits for; Active Bees by Project > Department, with bees of a chat without a project under "No project"; and ONE global Finished Bees. A project group never has a finished row of its own. Opening a chat opens its project and folds the others, except the pinned ones (`createBeeGroups().follow()`; only pins are saved). A heading shows its number of working bees, the pin, and a warning when a bee there stalled or failed by itself in the last 30 minutes, folded or not; the 1 s tick redraws when `beeWarnKey()` changes. Finished Bees starts closed and counts every bee that ever finished: `capWorkerHistory()` adds the records it drops to `droppedBees`, and the open list says how many are only counted. Queen Bee's own turns (`isQueenBee()`) never share the history limit of the bees: `capWorkerHistory()` keeps `WORKER_HISTORY_MAX` bees and, apart from them, `QUEEN_HISTORY_MAX` finished Queen turns (the last one of each chat first). A dropped Queen turn is never added to `droppedBees`, and a live or queued row of either kind is never dropped. Bees from before that total are counted once by `computeLifetimeDroppedBees()`: it only reads (backups with SQLite's `immutable` flag, links never followed), counts an id once, and `backfillDroppedBees()` raises the total to the result with `Math.max()`, never adds to it, behind the marker `beesLifetimeBackfillV1`. Under the test runner it is off unless a test asks for it. Opened, it groups by Project > Department. Folded groups and the closed list render no bee at all, and an open one at most `FINISHED_PAGE` until the user asks for more, so hundreds of finished bees stay fast. The panel is plain DOM without `backdrop-filter`, `will-change` or a scrollbar at rest (GPU-09, MNU-08).
- Safe-Wrapper: `createBeeGroups()` + `beePlacer()` + `groupBees()` in `web/bees_panel.js`, `capWorkerHistory()` in `server/state_store.mjs`, `computeLifetimeDroppedBees()` in `server/bees_backfill.mjs`

## Mechanism: Hive Studio

Studio is an opt-in layer per project: Queen (tier 1) → persistent Department Leads (tier 2) → workers (tier 3). Models
plan and edit; the server owns permissions, folders, snapshots, launch counts and the stop order.

### HST-01: Studio off is identical to a project without Studio
- Applies-To: server/studio.mjs, server/orchestrator.mjs, web/bees_panel.js
- Guard: studio:off-is-identical
- Rule: Every Studio behaviour hangs on `studioOn(project)` (`project?.studio?.enabled === true`). With Studio off, `queenBlock()` returns `""` so the Queen's prompt is byte-identical, `DEPT_DISPATCH` in her reply is not read, and `beesHtml()` returns the same bytes for `studio` unset, `null` or `{ enabled: false }`.
- Safe-Wrapper: `studioOn()` in `server/studio.mjs`

### HST-02: Three tiers, and Studio markers in quoted text are inert
- Applies-To: server/studio.mjs, server/orchestrator.mjs, server/wave_planner.mjs, server/handoff_notes.mjs
- Guard: studio:depth-cap
- Rule: `enqueueTask()` is the only caller of `addTask()` and refuses any tier above `STUDIO_MAX_TIER = 3`; Studio workers and seats run with `noSubagents: true`, so a CLI cannot add a hidden tier 4. `neutralizeControlMarkers()` and `neutralizeHandoffMarkers()` disarm `DEPT_DISPATCH`, `DEPT_REPORT`, `DEPT_PROPOSE_CLIMB` and `SHARED_FILE_REQUEST` like every other control marker.
- Safe-Wrapper: `enqueueTask()` in `server/studio.mjs`

### HST-03: The user's words reach every tier unchanged
- Applies-To: server/studio.mjs, server/orchestrator.mjs, server/studio_store.mjs
- Guard: studio:directive-verbatim
- Rule: The server, never a model, copies the user's request into each Lead and worker prompt with `directiveBlock()` and its SHA-256. `launchWorker()`, `runSteered()` and `runLead()` call `verifyDirective()` on the FINAL prompt, after any clipping, and refuse the launch (`directiveRefusal()`) when the text is missing, shortened or edited.
- Safe-Wrapper: `directiveBlock()` + `verifyDirective()` in `server/studio.mjs`

### HST-04: One gate decides who may write where
- Applies-To: server/orchestrator.mjs, server/studio.mjs, server/index.mjs
- Guard: studio:one-writer-admission
- Rule: `worktreesAllowed(project)` is the only reader of `useGitWorktrees` in `server/orchestrator.mjs` and is always false for a Checkpointed project (`isInPlace()`), so no item, thread or rework option can open a worktree there; writers in one folder are serialized instead. One-click turn Undo (`revertCheckpoint()`) answers 409 on a Checkpointed project before it touches git, because it would also put back files the user edited meanwhile.
- Safe-Wrapper: `worktreesAllowed()` in `server/orchestrator.mjs`

### HST-05: Any number of departments
- Applies-To: server/studio*.mjs, web/studio*.js
- Guard: studio:no-dept-cap
- Rule: No code limits, shortens or enumerates departments: no count constant, no `departments.length` comparison with a limit, no `slice(0, n)` of the list and no `switch` or literal comparison on a department id. A project works with 0 or 30+ departments; in Full Tilt every independent one starts at once (only the orchestrator's slot pool and hardware guards limit the bees), and `SOFT_HINT_ABOVE` is only a hint.

### HST-06: Lead threads stay hidden and /api/state stays slim
- Applies-To: server/state_store.mjs, server/studio.mjs, server/studio_store.mjs, server/v2_routes.mjs
- Guard: studio:hidden-threads-and-slim-state
- Rule: Department threads (`kind: "dept"`) are filtered with `isUserVisibleThread()` out of `snapshot()`, `searchMessages()`, broadcasts and the question / permission cards. `getStudioSummary()` and `summary()` return names, counts and statuses only; waiting work (`activeJob.queuedTasks`) is a capped list of short titles plus its total; department memory, briefs and results are fetched on demand and never enter `/api/state` (DAT-08).
- Safe-Wrapper: `isUserVisibleThread()` in `server/state_store.mjs`

### HST-07: Checkpointed files are restored one by one, never by git
- Applies-To: server/scoped_snapshots.mjs, server/storage_hygiene.mjs, web/hill_card.js, web/bees_panel.js
- Guard: studio:safe-checkpointed-restore
- Rule: `server/scoped_snapshots.mjs` starts no process and has no `checkout` / `reset` / `clean` / `stash`. Paths with `..`, `:` (NTFS streams), drives or control characters are refused and links are found with `lstat`, never followed. `restoreSelectedFiles()` with an empty selection writes nothing. Each file is first copied to `rejected/` and verified, then replaced only while its live hash still equals the one the user reviewed. `pruneClosedSnapshots()` runs only in the automatic storage pass and removes copies only for jobs that are merged, kept, cancelled or orphaned (or a finished Ever-Buzz run), and only for ordinary bees that have ended, for over 14 days: the row becomes `pruned` first, open, parked and unknown owners keep everything, one unreadable manifest keeps every copy of its project, and it never overlaps a snapshot being saved. A restore holds the project's write claim, so it is refused while a bee is writing there. Every bee with a snapshot offers "Review changed files"; the 409 of one-click Undo names that button. Changes outside a department's folders are shown on the review card as a warning and are never put back automatically.
- Safe-Wrapper: `createScopedSnapshots()` in `server/scoped_snapshots.mjs`

### HST-08: Lead routing keeps quota caps, and jobs stop before processes do
- Applies-To: server/router.mjs, server/orchestrator.mjs, server/index.mjs, server/studio_services.mjs, server/cycle_engine.mjs
- Guard: studio:lead-routing-and-stop-registry
- Rule: The automatic `pickLead()` skips SAVE seats and every quota pool at `LEAD_POOL_5H_CAP` (85 %), prefers another pool than the Queen's when the specialty (HST-11) does not decide, and never picks a tool-less `agy` seat by itself (it is only a visible suggestion). An `agy` seat counts as able to lead only when its own `--help` positively shows the read-only plan mode (`isPlanModeAgy()`: `agyPlanMode === true`; unknown is not enough). A `queenOnly` seat (Fable) leads only by a pin or a specialty, never by drag order or as a suggestion. A Lead the user pinned, Fable included, is an explicit choice: it is used above 85 % with a visible warning, while SAVE, the hard quota stops and the launch ceilings still apply. Every END NOW path calls `jobRegistry.stopAll("end_now")` before `killAll()`; an update hold and all three shutdown paths call `stopAll()` too, which writes the new status at once so nothing relaunches what is being killed. END NOW stops a job; an update or shutdown parks it for the user's Resume. WIND DOWN lets running seats finish, `runJobSeat()` refuses every new one (`held: true`; only the seats of a council that already runs are exempt), and the job parks. A refused launch is not an attempt and costs no launch budget.
- Safe-Wrapper: `pickLead()` in `server/router.mjs` + `stopAll()` in `server/studio_services.mjs`

### HST-09: Parallel tasks never lose or overwrite work
- Applies-To: server/studio.mjs, server/git_worktrees.mjs
- Guard: studio:parallel-tasks-stay-safe
- Rule: Only an Isolated job in Full Tilt overlaps its writers (`parallelJob()`), each in its own worktree and never more than `maxWorkers()` per department; Normal and Checkpointed jobs run one task at a time. `taskWaits()` decides the order: a task listed in `needs` must be done, tasks with overlapping `files` keep the Lead's order, and an unknown name or a plan without `needs` falls back to list order. Tasks and departments are both ordered by `waitGraph()`: a need always wins over list order and overlapping folders, only a need that would close a circle is left out (and reported), and no fallback ever starts something before what it needs. A failed department skips everything behind it before anything else starts. A Checkpointed task keeps the ONE snapshot from before its first bee; when a bee ends without success, `checkLeftovers()` puts foreign edits back and names the rest to the next bee. Every change of the job's branch (`integrate()`, `commitSnapshot()`, removing a merged worktree) runs inside `lockFor("merge:" + jobId)`; shared-file grants keep `lockFor("shared:" + projectId)`. A merge conflict is redone on top of the merged work at most `STUDIO_CONFLICT_RETRIES` times without using an attempt, then it counts as one; unmerged edits always stay on their own branch. `runTasks()` returns only when none of its tasks runs, and a stop or pause cancels the bees that still wait for a slot (`drainQueued()`; every pause goes through `parkJob()`).
- Safe-Wrapper: `runTasks()` + `taskWaits()` + `waitGraph()` in `server/studio.mjs`

### HST-10: A seat without quota is skipped, and launches stay bounded
- Applies-To: server/studio.mjs, server/orchestrator.mjs, server/router.mjs, server/cycle_engine.mjs, web/studio_setup.js
- Guard: studio:quota-failover-and-launch-limit
- Rule: When a Studio worker or Lead fails with `classifyWorkerFailure() === "quota"` (including `RESOURCE_EXHAUSTED`), `noteQuotaExhausted()` rests its whole quota pool until the reset time in the error (else a default), every later Studio pick excludes it, also one that already waits for a slot, and the same work moves to the next seat outside SAVE without using an attempt (a task whose seat the Lead named is blocked with the reason instead, HST-18). `runProvider()` notes the empty seat (`noteQuota`) before it wakes waiting bees or frees the slot. Only what the CLI reports counts (`failureText()`: error, stderr, last error event, and the answer text only when there is no other error), never a bee's prose about rate limits. A seat whose rest is over may be used again. The refused launch is refunded at most `STUDIO_MAX_QUOTA_REFUNDS` times per job, kept across Resume; after that it counts. The job parks only when no seat is left. A picture task without any generator parks nothing: it ends as `blocked_asset`, with the known reset time, and only it and the tasks that need it wait; Resume starts just those again. A Studio job may launch 16 seats per dispatched department, at least 24 and never more than `STUDIO_MAX_LAUNCHES_CEILING` (240); the limit is only ever raised, and only `createStudioBudget()` can pass 24, so Honey Climb and Ever-Buzz keep `CYCLE_CEILINGS`. Its time limit scales the same way: `studioMinuteLimit()` gives 30 minutes per dispatched department, at least 120 and never more than `STUDIO_MAX_MINUTES_CEILING` (720), only ever raised (`raiseMinutes()`, Studio jobs only), also on Resume.
- Safe-Wrapper: `noteQuotaExhausted()` + `quotaExcluded()` in `server/orchestrator.mjs` + `createStudioBudget()` in `server/cycle_engine.mjs`

### HST-11: A specialty is a preference, never a way around the quota rules
- Applies-To: server/specialties.mjs, server/router.mjs, server/orchestrator.mjs, server/studio.mjs, web/studio_setup.js, web/settings_modal.js
- Guard: studio:specialty-is-a-preference
- Rule: `SPECIALTIES` in `server/specialties.mjs` is the only table of preferred seats; a department without a stored `specialty` gets one from its name (`effectiveSpecialty()`), which is computed and never written back. `pickLead()` chooses the match only from its already filtered `usable` seats and `pickForTask()` only through `pickSpecialtySeat()` -> `pickFrom()`, so SAVE, caps, the Lead cap, resting pools, sign-in and concurrency apply unchanged and the user's drag order follows when no preferred seat is free. Order of decision: a pinned Lead or a manual pick, a seat the Queen or a Lead named (a Lead's choice is exact, HST-18), the Scout slot for scout items without a named seat (WRK-13), the specialty, the drag order; every seat passed over is named in the reason. `settings.specialtyRouting: false` removes the step for Leads and bees alike; both read the switch only through `withRoutingPrefs()`. The `fable` entry of a specialty counts for the Lead only; a bee reaches Fable by name alone (WRK-13), and `beeReadOnly()` lets its task decide whether it may write.
- Safe-Wrapper: `pickSpecialtySeat()` + `withRoutingPrefs()` in `server/router.mjs` + `effectiveSpecialty()` in `server/specialties.mjs`

### HST-12: Only a failed image run says that Nano Banana is cooling down
- Applies-To: server/tool_cooldowns.mjs, server/orchestrator.mjs, server/project_wizard.mjs, server/index.mjs, server/capabilities.mjs, server/router.mjs, web/tool_cooldowns.js
- Guard: local_image:nano-banana-evidence
- Rule: Gemini's image tool has a limit of its own, separate from its text quota. `noteImageRun()` starts a cooldown only when an image task ran on the Gemini seat, made no picture and failed with a quota error (error, stderr, an error step, or its answer without code). An answer in plain words needs a clear limit phrase and a failure beside it; questions, denials, conditions and words about the finished picture say nothing. Other work never counts, whatever it says about 429 or rate limits, and neither does a Gemini API key. A limit of the image tool itself (`isImageToolLimit()`: its own step failed, the line names pictures, or the text model still answered) does not rest Gemini's text quota or account (HST-10); a quota error that does not say so, and any other failure, is judged as usual too. Each run counts once. A picture that was made ends the cooldown, unless its run began before it. The time comes from the error (1 minute to 24 hours), else 5 hours marked as an estimate; a repeated error never moves a known time. While it cools down, automatic picks go to the generator on this PC, never silently to a paid API, and a choice the user makes still runs. In a Studio job without a ready local generator only that task waits (`blocked_asset`, HST-10). A seat or model a Lead names for an `image_gen` task never decides who draws it; the chat says so once per task. Saved are the reset time and counters (`toolCooldowns`); "busy" is always read live. The pills sit on the MODEL CONTROLS title bar, outside the Weekly / 5-hour bars, count down in the page (30 s) and are plain text.
- Safe-Wrapper: `createToolCooldowns()` + `imageQuotaEvidence()` in `server/tool_cooldowns.mjs`

### HST-13: Finished and paused cards wait while the chat works
- Applies-To: web/hill_card.js, web/pivot_card.js, web/app.js
- Guard: studio:rest-cards-hide-while-busy
- Rule: A card that says nothing runs (job finished, job paused, Ever-Buzz paused, Honey Climb paused, the closed "Restore files" row, the proof gate) is hidden while `threadIsBusy()` is true for its chat: a live turn, a thinking indicator, or a bee that is queued, starting or working. It comes back when the chat is idle. These cards are drawn from the live job (`studio.activeJob`), never from a chat message, so compaction and Fresh Start cannot remove them. A finished job (`ready`) holds the whole project, so its Merge / Keep card shows in every idle chat of that project; every other card stays in the job's own chat (v2.12.1). Cards that need a decision to go on and the file picker the user opened for this very job stay. `setThreadBusy()` is the only code that changes `S.busy`: busy counts at once, idle after a short settle time, so a card does not flash between two turns; Stop and a failed Regenerate are idle at once. Every `/api/state` corrects the turn and the thinking indicator of threads without a newer fact (`syncBusyFrom()`), so a lost event cannot hide a card for good. Live events, own clicks, snapshots and loaded queues are numbered by one counter, a request when it is sent, and an overtaken answer never changes a chat's state (`isNewestTurnFact()`).
- Safe-Wrapper: `setThreadBusy()` + `syncBusyFrom()` in `web/app.js`, `studioChatCards()` in `web/hill_card.js`

### HST-14: A task's fence and its return are checked by the server
- Applies-To: server/studio.mjs, server/studio_ownership.mjs, server/worker_return.mjs, docs/WORKFLOW_CONTRACTS.md
- Guard: studio:task-fence-and-return
- Rule: A Lead may give a task `leaveAlone` paths. `settleFence()` cleans them before the task is saved: a path that also stands in `files` may be changed (with a note), a path outside the project or with a wildcard is left out and named. Nothing else ever drops a fence: when it covers every folder the task may write (`closed`), the Isolated task ends as blocked before a launch is paid. `fencedChanges()` compares them with the real change: any slash, upper and lower case on Windows, new and deleted files, both names of a rename. Isolated, a hit fails the try and the work stays on the bee's branch. In the project folder itself it is only a warning on the card: never a violation, never put back, because the user may have made that edit. `files` stays a hint. A finished bee ends with `Proof:` and `Still open:`, read by `parseWorkerReturn()` from the whole reply before anything is clipped. `Changed:` always comes from the audited files, a proof is shown as "worker says", control markers and, in the whole answer, the report labels themselves are made harmless, the `Changed:` line is cleaned and bounded, and `BLOCKED:` stays the final line. The formats are in `docs/WORKFLOW_CONTRACTS.md`; the guard compares both sides.
- Safe-Wrapper: `settleFence()` + `fencedChanges()` in `server/studio_ownership.mjs`, `parseWorkerReturn()` + `returnLines()` in `server/worker_return.mjs`

### HST-15: Blind Review knows the request, the diff and the checks, and nothing else
- Applies-To: server/blind_review.mjs, server/studio.mjs, server/state_store.mjs, docs/WORKFLOW_CONTRACTS.md
- Guard: studio:blind-review
- Rule: `blindReview` is a switch per project, off by default, for Isolated jobs only. `runJob()` calls it at one place, after the Wax Seal and the proof and before the Queen's review, and never after a failed seal. The packet is built from exactly three things (the user's words, the raw git diff, the server's own check result) in a temporary folder that is always removed: no worker, Lead, department or Queen text can get in. The reviewer comes from a maker that wrote nothing in this job, is read-only and is paid from the job's launches. Limit: 2 reviews and 1 fix round in Full Tilt, 1 review and no automatic fix otherwise; both counts and the Queen's one automatic rework (`reworkRounds`, HST-19) are saved on the job, so Resume never gives one back. An answer without the whole asked JSON form is "not reviewed". A fix round that changed nothing still compares its findings. The diff goes through `safeParts()` with `secretName()` / `secretText()` like a council's (v1.0.0): a file that can hold a password or key, or whose name cannot be read, is never sent, and lines of the request or of the check result that look like one are left out (`withoutSecrets()`). A diff over 120,000 characters or with a withheld file is "partly reviewed"; a missing, failed or unreadable review and a change of only binary files are "not reviewed". Neither ever counts as passed. A finding is confirmed only when the server finds its quoted line in the diff or its quoted words in the request; a confirmed one that survives its fix goes to WRK-29.
- Safe-Wrapper: `buildPacket()` + `withPacket()` + `blindStatus()` in `server/blind_review.mjs`, `runBlindReview()` in `server/studio.mjs`

### HST-16: Plain bees never work around the departments
- Applies-To: server/studio.mjs, server/orchestrator.mjs
- Guard: studio:no-plain-bypass
- Rule: With Hive Studio on and a Studio job open or at least one department, a DISPATCH_PLAN of Queen Bee with a writing worker starts nothing (an open job holds the project even when its departments were archived meanwhile): `plainPlanHold()` answers for her own turn, for an approved plan card (a job may have become ready since the card was made) and for the automatic rework after a review. A plan is refused as a whole, never thinned out: its PLANNED_OPS are dropped with it, so `planned.md` is not touched. A plan of only read-only scouts runs. Deep Research only reads: its bees are forced to read-only and a DEPT_DISPATCH in it starts no job. With an open job the chat names that job and says what the user has to decide (Merge or Keep, Resume or stop, or wait). Without one she is asked exactly once (`STUDIO_REDO_PROMPT`) to use DEPT_DISPATCH, and a second plain plan ends as a notice, never as a loop. `queenBlock()` puts the open job into every full block and every one-line index (`studioHoldNote()`), so she knows it before she plans, and, in the chat that owns the job, how to stop it when the user asks (WRK-32). A shortcut or `/batch` the user typed is the user's own choice and is not refused. A new automatic way to start writing bees from her text must ask `plainPlanHold()` too.
- Safe-Wrapper: `plainPlanHold()` + `studioHoldNote()` in `server/studio.mjs`, `sayPlainHold()` in `server/orchestrator.mjs`

### HST-17: No isolated work starts while files are missing from Git, unless the user said so
- Applies-To: server/uncommitted_files.mjs, server/git_worktrees.mjs, server/studio.mjs, server/orchestrator.mjs, server/index.mjs, server/v2_routes.mjs, web/file_check_card.js, web/styles.css, web/app.js
- Guard: studio:open-files-choice
- Rule: A worktree starts from a commit, so files that are not in Git are missing in it. `worktrees.create()` itself refuses with `uncommitted_files` unless the project is clean or the recorded answer (`fileChoice`) covers exactly this list of files; it looks again right before `git worktree add`, so no caller (Studio, plain bees, Honey Climb, Ever-Buzz) can go around it. `merge()` asks the same question again. The user answers one card inside the page: save the ticked files to Git first (suggested), work in the project folder, start without them, or cancel. Saving is a local commit on the current branch, never pushed, built in an index of its own: work that is already staged stays as it was, the project's hooks run and are never bypassed, and a refused commit changes nothing. Files that look like secrets (`.env*`, keys, token-like text, also `password: value` without quotes outside of source code, and UTF-16 text without a mark) are refused on the server too; files over 50 MB start unticked; ignored files are never listed; saving is off during a merge or rebase and on a detached HEAD. A save and a merge of the same project never overlap (`withProjectLock()`). The index of a save starts from the commit read first, so `saveTicked()` looks at HEAD and the branch again right before the commit and at the parent of its own commit afterwards; when somebody else committed in between, the branch goes back with a compare-and-swap (`git update-ref <ref> <parent> <commit>`, never a reset of files) and the answer is `list_changed`. When the staged list cannot be refreshed after a save, the save still counts: the answer and the next card name the commit and the exact command for only those files. A project without any commit can neither save nor start without the files, on the server and on the card. A card without a chat shows only in its own project and names it. The card's classes start with `ufc-`; it shares no class with the "files changed" card (`fc-`), and `web/app.js` finds it by `[data-fc-card]`. Without the files, every brief names what is missing. The seed for production files (MTH-02) is never used for the user's files. The answer is bound to the repository, branch, commit, list and staged state it was given for. A folder in the place of a file is never saved. Right before the commit the prepared contents are read back from Git and checked again, private keys inside binary files included. No click on the card is ever silent (v1.1.1): the button says what it does while it runs, a refusal shows its reason, a card the server no longer holds says so and leaves (`keepOnly()` after a reconnect), and a redraw that fails never stops the answer. Cancel always goes through, also while another answer runs. The card names the bees that wait. Every place that takes or gives back a project's write slot calls `noteWriters()` or `wakeGuardWaiters()`, so an open card learns at once, without a timer, that Save is possible again, and the ticks stay. When the writer is done and the waiting bee would not get a copy of its own any more, `waitForAnswer()` ends with `not_needed` and the launch is decided again from the start: the same rules as for a bee that starts then, never a skipped answer for an isolated copy.
- Safe-Wrapper: `listUncommitted()` + `coversFiles()` + `saveTicked()` + `withProjectLock()` in `server/uncommitted_files.mjs`, `withFileCheck()` in `web/file_check_card.js`

### HST-18: A seat a Lead names is used exactly, or its task says why not
- Applies-To: server/orchestrator.mjs, server/studio.mjs, server/discovery.mjs, server/router.mjs, web/bees_panel.js, web/studio_hive_view.js
- Guard: studio:lead-seat-is-exact
- Rule: `provider` (and `model`, only together with it) in a Lead's DEPT_DISPATCH is honored for reading and for writing tasks: `pickNamedSeat()` returns that seat and that model or `blocked: "seat"`, never another seat. SAVE, caps, sign-in, resting pools and the protocol hold unchanged, and a seat without a read-only mode never gets read-only work. A model must be one the app knows for that seat (`seatModelBlock()`). When the choice cannot run, only that task ends as blocked, with the reason in the chat; the job goes on. Without a choice the Scout slot, the specialty and the drag order decide as before. The planning prompt names the exact syntax and the seats that are free (`seatGuide()`). A bee that may not start yet always shows what it waits for: `waitText()` names the bee in front and its chat, and the department and the task carry the same text (`waitingFor`).
- Safe-Wrapper: `pickNamedSeat()` + `waitText()` in `server/orchestrator.mjs`, `seatModelBlock()` in `server/discovery.mjs`

### HST-19: A retry is only offered when it can run, and dropped work is always named
- Applies-To: server/studio.mjs, server/orchestrator.mjs
- Guard: studio:no-silent-retry-drop
- Rule: `reworkVerdict()` is the only place that decides whether a finished job may start one more round by itself (Full Tilt, `QUEEN_REWORK_ROUNDS` not used up, no stuck seal, a fix round left, the job not stopping). `runJob()` asks it before the Queen's review, so her prompt offers DEPT_DISPATCH only when it can run and otherwise says why not and forbids a promise, and asks it again with her answer in hand, because the protocol may have changed. Work she asked for that does not start (no retry left, an unknown or refused department, an unreadable section, a review of plain bees) is named in the chat with the reason and what the user can do (`sayDropped()`, `sayDeptDropped()`), never only in a note to her. A review that did not run is called that, never a request for more work. Refused work uses up no round.
- Safe-Wrapper: `reworkVerdict()` + `sayDropped()` in `server/studio.mjs`

### HST-20: Queen's Royal Council starts only from the user's own click after the quota warning
- Applies-To: server/council.mjs, server/council_service.mjs, server/council_presets.mjs, server/v2_routes.mjs, web/council_start.js
- Guard: studio:royal-needs-click
- Rule: It is never recommended: `recommendCouncil()` answers FAC, HC or nothing, and the setting cannot be switched to anything but "never". `POST /api/v2/council/royal-warning` is the only source of a start token; the token belongs to one project, works once and ends after 5 minutes. `run()` refuses a start without `confirmed: true` and that token (403 `royal_not_confirmed`), and the engine refuses again without `userConfirmed`. The page asks for the token only when the user opens the warning, sends it only from the Start button inside it, and puts the focus on Cancel. The warning shows the real number of turns and that Max can use 5x or more usage than Medium. The token is also bound to exactly what the warning showed: the request, the seats with model and effort, and the turns; when one of them changed, the user is asked again.
- Safe-Wrapper: `royalWarning()` in `server/council_service.mjs`, `createCouncilLauncher()` in `web/council_start.js`

### HST-21: The user decides whatever a council left open
- Applies-To: server/council.mjs, server/council_presets.mjs, server/council_service.mjs, web/studio_council_view.js
- Guard: studio:council-user-decides
- Rule: The last round of HC and QRC is Shared-Plan Co-Editing. Pass A merges only texts that match near-exactly (`sameText()`: spacing, capitals, paired marks and a closing full stop), so "must" and "must not", or "> 5" and "-5", stay two versions side by side. Pass B always runs, also without a conflict. Only an APPROVE in Pass B for exactly the final text counts as signed; a silent seat, or one whose choices add up to other words, does not. New wording from REVISE is an open alternative and never final by itself. An objection, new wording, a missing seat, differing votes or a 2-2 split end as `needs_user_decision`, with the answer and the objection or both versions next to each other; Accept, Follow and Reject are saved with the run. Weights are shown and settle nothing. On a code check the model that built the code sits out; Queen Bee's own model may help plan. The summary of FAC is always called "Queen's summary, not signed off". Following a seat that said nothing about a split section still needs a pick. While the full answer is not on the screen, nobody can decide. A stuck-bug brief is used only when it was signed or accepted by the user.
- Safe-Wrapper: `mergeSharedPlan()` + `signOffs()` + `openPoints()` + `decide()` in `server/council.mjs`, `councilDecisionHtml()` in `web/studio_council_view.js`

### HST-22: One validator for every council, and never a council of one
- Applies-To: server/council_presets.mjs, server/state_store.mjs, server/council.mjs, web/council_settings.js
- Guard: studio:council-one-validator
- Rule: `normalizeCouncil()` checks every saved or loaded council setting: 1, 3 or 5 rounds, at least two models switched on, real model names and levels. A seat list from before v2.13.0 that the user edited becomes a custom team and is never replaced; an untouched one gets the new defaults; "Quick Decision seats" is gone. `resolveCouncil()` alone says who sits, who sits out and why (built this code, on SAVE, signed out, out of quota, no read-only mode, no such level), and fewer than two seats never start. The number of turns on a card is the number of turns that run (`councilTurns()`). When fewer than two seats are left in the middle of a council it stops (`quorum_lost`), and its finished rounds stay. Seat names that differ only in capitals are one name.
- Safe-Wrapper: `normalizeCouncil()` + `resolveCouncil()` + `councilTurns()` in `server/council_presets.mjs`

### HST-23: Every checker looks at one frozen commit, and a second fix asks first
- Applies-To: server/parallel_qa.mjs, server/parallel_qa_service.mjs, server/live_test.mjs, server/live_harness.mjs, server/council_stages.mjs, server/council_service.mjs, server/studio.mjs
- Guard: studio:parallel-qa-frozen-hash
- Rule: "Check and live test" reads the commit once (`freezeCommit()`, `git rev-parse HEAD`) and uses that hash everywhere, never "HEAD" again. The code check and the live test both read files exported from it (`exportCommit()`, an index of its own, the user's repository is not touched), and every checker's record carries the hash. `assertSameHash()` fails a checker that reports another one, and its findings are not used. The change is split at file borders into parts below 250,000 bytes (`chunkDiff()`), smaller when a model of this council takes less; a file bigger than a part goes on in the next one, and nothing is cut off. The builder sits out of the code check. Pictures are taken only while the check holds the one heavy-task slot (`heavySlot()`, WRK-25), one page after the other, in a background tab of the built-in Browser (BRW-03), and the messy test data lies in the temp folder only (`assertTempFolder()`). Both lists become one: measured, or found by two models, counts as confirmed; anything else is checked by a model that did not report it, and what nobody could check stays open. At most one fix pass follows (`QA_MAX_FIX_ROUNDS`), only for a Studio job in its own branch and only when the user left that box ticked on the start card. Then only what failed runs again, on the new commit. What is left goes to the user. A checker that broke off never counts as "nothing found". The extra council stages only propose: a stuck-bug brief goes on the stuck card, "Look and design" names one choice, "After release" names checks, and none of them starts work or changes a file (`stageOutcome()`). A model that cannot open pictures is shown as sitting out, with the reason. Two models confirm each other only when they clearly mean the same (`surelySame()`); a loose match gets a second look. A list with one unreadable entry is unreadable, no list is shortened, and a problem without a file counts as fixed only when every file of its part was checked again. The live copy answers its own page only, its measurement cannot be sent by the page, a switched-off or covered control counts as missed, and a cancelled check also stops the fix pass it started.
- Safe-Wrapper: `runParallelQa()` + `freezeCommit()` + `chunkDiff()` in `server/parallel_qa.mjs`, `stageOutcome()` in `server/council_stages.mjs`

### HST-24: A secret never reaches a council through a Git difference
- Applies-To: server/diff_parts.mjs, server/council_evidence.mjs, server/council_stage_evidence.mjs, server/parallel_qa.mjs, server/parallel_qa_service.mjs, server/studio.mjs
- Guard: studio:model-diffs-hold-no-secrets
- Rule: Every Git difference that a council or "Check and live test" reads goes through `safeParts()`: tracked, staged, committed, released and saved-copy changes alike. A file whose old or new name can hold passwords or keys, or whose changed lines look like one (also deleted lines), is only named. Git is always asked with `DIFF_CONFIG` and `DIFF_FLAGS`, so the user's own prefix settings never hide a name, and a header that cannot be read stops the check. A failed Git command is an error, never "no change". When nothing readable is left, no council starts.
- Safe-Wrapper: `safeParts()` in `server/diff_parts.mjs`, `readableChange()` in `server/council_evidence.mjs`

## Mechanism: Production Methods

A project may have a production contract: which method makes each hard part, what must be proven before work is scaled up,
and which real assets are owed. SQLite holds the approved revision; models propose, the server decides, the user approves.
A project without a contract is a legacy project and behaves exactly as before.

### MTH-01: Every rule and ban names its exceptions
- Applies-To: server/methods.mjs, server/db_store.mjs, server/design_rules.mjs
- Guard: methods:contract-and-exceptions
- Rule: `validateContract()` refuses a rule or ban without a non-empty `exceptions[]`, an exception without `id`, `predicateId`, `grantedBy`, `scope`, `expires`, `requiresInstead`, `ceiling` or `recordedAs`, a project-wide scope, an unknown predicate and a ceiling above the predicate's own. A detector entry names a curated detector with plain words and globs; a pattern or code in a contract is refused. The hash is SHA-256 over `canonicalJson()`. The files in `docs/production` are copies: `checkExportDrift()` only hashes them, an edited one makes the gate stale (`policy_export_drifted`) and is never read as policy. The `method_*` tables are additive (DAT rules; `schema_version` stays).
- Safe-Wrapper: `validateContract()` + `checkExportDrift()` in `server/methods.mjs`
- Exceptions: `user_edited_export` (an edit the user approves becomes a new revision); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-02: Only the server grants an exception
- Applies-To: server/methods.mjs, server/production_gate.mjs, server/method_checks.mjs, server/git_worktrees.mjs, server/index.mjs
- Guard: methods:server-only-grants
- Rule: Exceptions point at the fixed predicate list `PREDICATES`; `issueGrant()` accepts only one that the approved contract names, with real folders, one pillar or named assets, and `user_click` ones only with the user's own click. Every use asks `evaluateGrants()` again: a new revision, the end time, an expiry event or `revokeGrant()` ends a grant. Text such as `// METHOD_OK` in code or in an answer is never read as permission, and a bee's edit under `docs/production` is refused. Worktrees (v2.9.1): `create()` puts the approved files of `productionFiles()` into every new worktree as a commit of its own and remembers it in `refs/hivemind/seed/<id>`; `syncSeed()` renews them when a job is resumed, and `baseCommit` never moves. `diffBase()` hides these files from a diff only while they are unchanged. `merge()` refuses a changed copy (`production_docs_changed`) and otherwise merges a child commit without them, so the user's own copies are never written, moved or staged. Every `worktrees.merge()` passes `ownFiles`, as paths inside the project.
- Safe-Wrapper: `issueGrant()` + `evaluateGrants()` in `server/production_gate.mjs`
- Exceptions: `registered_vector_or_hud` (parts the approved contract draws in code on purpose); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-03: An undecided method never becomes a plan
- Applies-To: server/methods.mjs, server/production_gate.mjs, server/studio.mjs
- Guard: methods:rejected-methods-stay-out
- Rule: A contract with an undecided method stays `unresolved` and starts nothing but research. `pivot()` puts a failed method on the list of its pillar; that list outlives revisions and restarts, `saveDraft()` and `approve()` refuse a contract that brings it back, and `addLeadTasks()` hands out no brief that asks for it. After `MAX_PIVOTS` (2) changes the answer is `target_or_budget_review_required`.
- Safe-Wrapper: `refusedEntry()` in `server/studio.mjs` + `pivot()` in `server/production_gate.mjs`
- Exceptions: `hard_constraint_single_method` (a hard limit leaves one method); `local_or_supplied_evidence` (facts from local files or the user, provisional); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-04: Proof comes before scaling
- Applies-To: server/production_gate.mjs, server/studio.mjs, server/orchestrator.mjs, server/v2_routes.mjs
- Guard: methods:one-admission
- Rule: `admit()` is the one decision for every automated start: Studio start, Resume, Lead briefs and each task, Start Work, saved workflows, `/batch` and every bee in `runWorkers()`, Honey Climb and Ever-Buzz. While the gate is closed only research that cannot write, the proof job of one pillar and folders the user freed may run, and the last two only with a contract that is approved, decided and unchanged. Manual means a shortcut the user typed just now: an approved plan of the Queen and a scheduled task ask the gate. A freed folder counts only for a Studio task, which the server keeps inside its paths, never for the `owns` label of another bee. Labels open nothing: read-only is forced by the server, and a proof job has a server-owned budget of bee starts and new asset files (`PROOF_LIMITS`). An unreadable contract starts nothing. New automatic ways to start work must ask `admit()` too.
- Safe-Wrapper: `admit()` in `server/production_gate.mjs`
- Exceptions: `bounded_proof_work` (the small proof job); `user_continue_unproven` (the gate opens as accepted, never as proven); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-05: No silent placeholders
- Applies-To: server/method_checks.mjs, server/studio.mjs, server/methods_upgrade.mjs
- Guard: methods:detectors-and-obligations
- Rule: `runDetectors()` looks at the changed files before they are taken over. In an Isolated job a clear hit is refused; Checkpointed work is already in the folder, so it becomes a visible debt that keeps the gate closed; an unclear hit is a debt too and costs no proof attempt. An edited file of `docs/production` is settled once it has the server's own bytes again. The detectors are plain code with linear cost. Finding nothing never proves an asset: `auditObligations()` wants every owed file on disk, not flat, and used by the project. An upgrade (v2.9.1, `proposeArt()`) requires only pictures the game itself uses, and its proposal passes that same audit; scratch folders neither count as art nor as a user of it, and art nothing uses is listed with `required: false`. A broken approved contract is only repaired as a new revision after the user's click.
- Safe-Wrapper: `runDetectors()` + `auditObligations()` in `server/method_checks.mjs`
- Exceptions: `user_approved_greybox` (stand-ins in named folders until the proof); `registered_vector_or_hud` (vector or HUD parts the contract names); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-06: Proof is a real, current picture
- Applies-To: server/production_gate.mjs, server/proof_capture.mjs, server/godot_capture.mjs, server/motion_check.mjs, server/motion_worker.mjs, server/studio_services.mjs, server/hill_verify.mjs, server/headless_rules.mjs, web/pivot_card.js, docs/WORKFLOW_CONTRACTS.md
- Guard: methods:current-real-capture
- Rule: A proof picture is taken by the server with a real renderer (`validateCaptureCommand()`, WRK-23). It counts only for the same contract revision, capture recipe and integrated work it was taken from; a blank, cancelled, missing or older one leaves the part `UNVERIFIED`. Every judged picture is written to `method_evidence`. `verifyCaptureProvenance()` in `server/proof_capture.mjs` checks each picture before anybody judges it: written after the capture began, the expected size, not blank, real movement where the part moves, no copy of a concept picture, and the same work before and after. Godot runs with its real Vulkan renderer (`buildGodotCaptureCommand()`), at the size the project itself sets, because Movie Maker ignores another one. Before any launch, the import included (v2.9.1): `scanWindowCalls()` reads every `.gd` and `.cs` file, addons too, and code that sets the window's mode, position or screen without an early return for `HIVEMIND_CAPTURE` (or the `movie` feature) stops the capture with `fullscreen_risk` and its file and line; a scan that cannot finish stops it too. `pickProofScene()` never knowingly films a boot, title or menu scene (`proof_scene_needed`). The launch is `--windowed --single-window`, `HIVEMIND_CAPTURE=1` comes from the server only, a project command that starts Godot gets the same checks whatever was granted, and nothing is tried again on the visible desktop. The scan blocks the known ways to a fullscreen window; it is no wall against plugins or compiled code. A command that opens an off-screen window needs `capture_ladder_rung`, a visible one `approved_playtest`; a web part uses the built-in Browser at desktop width and never starts a browser of its own (BRW-03). A capture takes the one heavy-task slot (`heavySlot()`), so it never runs beside the local image generator (WRK-25). `probeToolchain()` only looks at files: it installs and starts nothing. The pictures live in `<dataDir>/proof-captures/` (disposable, DAT-03) and are sent out only while their hash still matches. Before the raw frames of a Godot capture are deleted (v2.12.0), `checkMotion()` compares up to 60 consecutive ones in a worker thread, one picture at a time, with a time limit that also ends on Stop. It reports how many of them it checked and why it stopped early, one cell alone counts only from a strong change on, and it only warns: `proof.shown`, `captureHash` and the verdict are fixed before it runs and never depend on it. Up to two suspect pictures are stored as `frame_4` and `frame_5` in their own `suspects` list with their own hashes, and no reviewer gets them. `engineLog()` keeps the count and the first three cleaned `ERROR:` / `SCRIPT ERROR:` lines of Godot, the import included, even after exit code 0, and no output of the capture at all is "log not available", never "no errors".
- Safe-Wrapper: `createProofService()` in `server/proof_capture.mjs` + `recordVerdict()` in `server/production_gate.mjs`
- Exceptions: `capture_ladder_rung` (the server's own offscreen capture); `approved_playtest` (a visible window the user approved); `no_visual_output` (a part without a picture is judged by its output); `user_supplied_capture` (the user's own picture, never proven); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-07: The server decides the verdict
- Applies-To: server/production_gate.mjs, server/visual_critic.mjs
- Guard: methods:verdict-order
- Rule: `computeVerdict()` has no scores and one order: UNVERIFIED, MISSING_ASSET, METHOD_FAILURE_PIVOT, IMPLEMENTATION_FIX, POLISH, PASS. A pivot needs two makers or the user (`confirmed`), or two focused fixes without a gain (`plateau`, worded as "two focused fixes did not improve this"). Only a focused fix judged on a valid picture counts as an attempt; a missing asset, an empty quota and a cancelled run never do. Attempts are kept per project, pillar, observable and revision, pivots per project and pillar, both in SQLite. A ceiling only lowers a verdict. The reviewer (`judgeObservables()`) answers in four words per point (meets, close, misses, cannot_tell) and never in numbers. When it blames the method, `confirmMethodLimit()` asks a reviewer from another maker, who is not told about the first answer; without a second maker the user decides.
- Safe-Wrapper: `computeVerdict()` in `server/production_gate.mjs`
- Exceptions: `single_maker_connected` (the same maker reviews, and it can never confirm a method failure); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-08: Merge, tick and gate are separate decisions
- Applies-To: server/studio.mjs, server/production_gate.mjs, server/orchestrator.mjs, server/v2_routes.mjs, web/pivot_card.js, web/hill_card.js
- Guard: methods:merge-is-not-proof
- Rule: The Wax Seal says that the work builds; `spent.proofSeal` beside it says whether the hard parts are proven. Checks the user approved with the contract run in the Wax Seal, and a required one that did not run makes it `unverified`. While the gate is closed `acceptJob()` merges only with `confirmQualityUnproven: true`, never opens the gate, and no plan item is ticked. The Queen's review gets both seals and the exceptions in force. A passed proof does not open the gate by itself: the user approves the picture they saw (`approveProof()` with its `captureHash`; a newer proof is refused). The `/production-gate` routes take only the exceptions in `USER_EXCEPTIONS`, unknown fields are refused, and a grant is ended only through its own project. The proof card (`web/pivot_card.js`) is plain DOM in the chat (GPU-00, GPU-01), stays hidden without an approved contract, shows a closed gate even before the first job, offers "Continue Without Proof" after a question (`accepted_unproven`, never PASS), calls a plateau only "Two focused fixes did not improve this", and says before a merge that scaling stays locked.
- Safe-Wrapper: `runProofSeal()` + `acceptJob()` in `server/studio.mjs`
- Exceptions: `user_continue_unproven` (the user goes on without proof); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)


## Mechanism: Honey Climb

Honey Climb (try, measure, keep only strict gains) and Ever-Buzz (endless) (bounded work cycles) share one engine,
`server/cycle_engine.mjs`. A model never decides that it succeeded.

### HIL-01: A climb needs a locked spec and the user's own Arm click
- Applies-To: server/hill_climb.mjs, server/studio.mjs, server/v2_routes.mjs, web/hill_card.js
- Guard: hill_climb:spec-and-user-arm
- Rule: `validateClimbSpec()` demands a concrete goal, narrow `owns`, at least one guard command, a measurable target and limits within the ceilings, protects every file that decides the result, and returns a deep-frozen spec with its SHA-256. `arm()` needs `userConfirmed === true`, `source: "user"`, hands-off consent, the exact named files and the exact revision hash; any later change to spec or workspace burns the token. Only the HTTP route behind the Arm button calls it: a Lead, Turbo, Start Work, a timer or Ever-Buzz can propose a climb but never arm one.
- Safe-Wrapper: `createClimbArmory()` in `server/hill_climb.mjs`

### HIL-02: The server measures, and only a strict gain is kept
- Applies-To: server/hill_climb.mjs, server/hill_verify.mjs, server/image_metrics.mjs, web/hill_card.js, web/studio_hive_view.js
- Guard: hill_climb:server-measured-and-strict
- Rule: Results come from the server's own runs of the verifier (median, noise = 1.4826 × MAD, never a shell). `isStrictImprovement()` keeps an attempt only when it beats the best by MORE than `max(minDelta, 2 × noise)`; a tie, noise or an unreadable number restores the best checkpoint. A baseline noisier than the distance to its target is refused. No "% match" is ever computed or shown, and percentages in a critic's notes are stripped.
- Safe-Wrapper: `measureCandidate()` in `server/hill_verify.mjs`

### HIL-03: Honest pictures, and resets only inside Royal-Swarm's own worktrees
- Applies-To: server/hill_climb.mjs, server/git_worktrees.mjs, server/checkpoints.mjs, server/studio.mjs, web/hill_card.js
- Guard: hill_climb:visual-honesty-and-reset
- Rule: `checkVisualHonestyDiff()` stops a climb that adds mesh files, bpy scripts or procedural meshes. The visual critic comes from another maker than the worker and is asked twice with A and B swapped; only two agreeing answers count. The first render waits for the user. `git reset --hard` and `git clean` exist only in `resetTo()`, after `ownWorktree()` proved an `hmd/*` branch, the exact real path `<dataDir>/worktrees/<project>/<worker>`, its own git root and the matching HEAD, so the user's checkout can never be reset. `resetToTree()` first commits an unfinished attempt aside and then goes through `resetTo()`. The first render is copied to `<dataDir>/honey-climb-captures/<runId>/` before the folder is put back and is served only by its run id behind the access token; without a visible picture "Looks right" stays disabled.
- Safe-Wrapper: `resetTo()` in `server/git_worktrees.mjs`

### PST-01: Ever-Buzz is bounded, and only the user starts or resumes a run
- Applies-To: server/cycle_engine.mjs, server/hill_climb.mjs, server/studio.mjs, server/v2_routes.mjs, server/runners.mjs, server/work_timers.mjs, web/hill_card.js
- Guard: hill_climb:ever-buzz-bounded
- Rule: Every run has a measurable stop condition plus limits for hours, cycles, cycle length, launches and no progress, none above the frozen `CYCLE_CEILINGS`. Quota spend only adds up: a window reset never refunds it, a resumed run keeps it, and a missing window or a reading older than 15 minutes refuses a launch (each window carries its own `fiveHAt` / `weeklyAt`; the time of the request is never used as the age of a reading). One exception (v2.10.0): a plan without a 5-hour window may run on its weekly limit alone, only while the provider itself said so (`fiveHAbsent === true` with a `fiveHAbsentAt` at most 15 minutes old) and the weekly reading is fresh. Its 5h stays `null` (never a made-up 0 %), the weekly cap of 10 % still holds, and a 5h value that is missing without that flag refuses. A Claude rate-limit file (`claude-cli`) is not the provider's word here: its events often name one window only (v2.12.1). A lower reading inside the same known, still running window (reset times at most 2 minutes apart) corrects an old value: it adds 0 spend and refunds nothing. A drop with a moved, passed or unknown reset time is charged as a new window. A job rests only after all its CLIs have exited (0 tokens). A restart, update, shutdown or WIND DOWN parks it. `POST /api/v2/ever-buzz/:runId/resume` is the only way on (`userInitiated === true`): it reads the quota fresh, keeps the original deadline and launch count, and checks the stop condition before the first new cycle. A paused Honey Climb goes on only through the user's `decision` route: `resumeClimb()` refuses while another job runs (it stays paused), sends a changed spec back to the Arm card, restores the best checkpoint, and keeps the attempts, launches, quota spend and running time already used. Stop always targets the run it names, never the Studio job beside it. Protocol changes, work timers and the scheduler have no path into it. Codex's own unattended goal loop is never used.
- Safe-Wrapper: `createEverBuzzService().resume()` in `server/studio.mjs`

## Mechanism: Telemetry

The usage bars, the router and the autonomous quota gate all read one snapshot, `buildTelemetry()`. A wrong or old number
there sends work to an empty subscription or blocks a full one.

### TEL-01: A live usage read decides, window by window
- Applies-To: server/telemetry.mjs, server/codex_oauth_usage.mjs, server/claude_oauth_usage.mjs, server/plan_detect.mjs, web/usage_chart.js
- Guard: telemetry:live-quota-authority
- Rule: `classifyCodexWindows()` is the only reader of a Codex rate limit (live answer, session rollouts, override file). It names a window by its length (4-6 h = 5h, 6-8 days = weekly, any other length is ignored) and uses the position only when neither slot carries a length. A window counts as absent only when its slot is an explicit `null` beside a recognized one; a missing key means unknown. Claude (v2.12.1): an answer or a rate-limit file with a readable `seven_day` and no trace of a 5h window says the plan has none (`fiveHAbsentAt`, `saysNoFiveH()`); any other 5h-like key or `limits[]` entry, a scoped one and a broken value (`false`, `0`, `{}`) included, says nothing. The live answer clears every older 5h value, a `claude-cli` file only one whose window is over (`stillRuns()`). A remembered 5h value whose reset time has passed is dropped from the snapshot and from the cache file (`forgetEnded5h()`), so an old number never comes back; the same goes for a 5h value from a rate-limit file, and for one without any time, which could never be seen to end. A cache entry with no value left is removed. Every window carries its own `…At`, `…Source`, `…LiveAt` and `…AbsentAt` through the readers, the cache file and the snapshot, and `pickWindowValue()` is the only code that chooses between two views of a window (files, live reads, cache, shared Claude 5h). The newer live read wins, up or down, even with an earlier reset (plan upgrade). `…LiveAt` stays as a floor: a local or cached value measured at or before it never comes back, except a higher Claude CLI event less than 60 s older than the live read. Only `claude-oauth`, `codex-oauth` and `agy` count as live; a browser value, a rollout and an old cache entry never do. A live read is dated with the start of its request. The sign-in modules only read: they never write, rename or refresh a credential file, and no token, path or raw error reaches a snapshot (only the codes `ok`, `expired`, `unauthorized`, `rate_limited`, `error`, `missing`). A chart, a model card and the HOTTEST 5H tile show a row, marker or number only for a limit that exists (`hasWindow()`): no empty 5-hour bar for a weekly-only plan, and one quiet line when nobody has a 5-hour limit. One Refresh click reads the usage once; the provider list then only rescans the CLIs.
- Safe-Wrapper: `pickWindowValue()` in `server/telemetry.mjs` + `classifyCodexWindows()` in `server/codex_oauth_usage.mjs`

## Mechanism: App Actions

Queen Bee knows this app's own settings and can suggest a change. A suggestion is a card; the change is the user's click.
Text from a model, a file, a web page or a bee must never be able to change the app.

### ACT-01: One registry and one apply path for every setting
- Applies-To: server/app_actions.mjs, server/index.mjs, server/state_store.mjs, web/settings_modal.js
- Guard: app_actions:one-registry-one-path
- Rule: Every key of `freshSettings()` (nested objects key by key) has an entry in `APP_ACTION_REGISTRY` or a written reason in `chatExempt`; a new setting without one fails the build. An entry is typed (`tier` read / confirm / panel, `scope`, `expose`, `read`, `validate`, `apply`, `undo`) and there is no generic patch action. Keys, sign-ins, CLI paths, endpoints, restores, deletes, installs, updates, hardware acceleration (SET-01, SET-02), the voice folder (SET-06), contract and proof approval (MTH-02), Arm (HIL-01) and Ever-Buzz (PST-01) are `panel`: a card may only open their real control. Routes and cards change a setting through the same `sharedApply` functions, so every follow-up (limits, waiting bees, CLI scan, broadcasts) happens on both. `setPriority()` refuses an unknown seat before it changes anything.
- Safe-Wrapper: `sharedApply` in `server/index.mjs` + `uncoveredSettings()` in `server/app_actions.mjs`

### ACT-02: Model text is never consent
- Applies-To: server/orchestrator.mjs, server/app_actions.mjs, server/wave_planner.mjs, server/handoff_notes.mjs, server/peer_collab.mjs, server/studio.mjs
- Guard: app_actions:model-text-is-not-consent
- Rule: `APP_LOOKUP` and `APP_ACTIONS` are in every list of control markers, so bee output, notes and synced text are defused. Inside a code block, a quote or an indented block they are plain text: they neither start nor end a section. They count only in the Queen's own reply to words the user typed (`options.chatText`) in a visible chat; schedules, plan runs, workflows, voice relays, resumed work, reviews and Direct models never lead to a card. `offer()` only reads: it checks at most the first proposals, posts at most 3 cards and names how many remain. Everything else the model wrote in a proposal is dropped.
- Safe-Wrapper: `appTurn()` in `server/orchestrator.mjs`, `hideQuotedMarks()` in `server/wave_planner.mjs`

### ACT-03: A click is bound to one card, works once, and carries no value
- Applies-To: server/app_actions.mjs, server/index.mjs, server/production_gate.mjs, server/methods_upgrade.mjs, server/state_store.mjs, web/app_action_card.js
- Guard: app_actions:bound-single-use-click
- Rule: `POST /api/app-actions/respond` takes `{ threadId, messageId, actionId, decision }` and nothing else, and only with the desktop's own token in the header; it is not reachable through `/remote/*`, `offerPermissions()` or a bee's token (RMT-01). What a card may do lives in memory only (frozen arguments, hash of the value shown, 30 minutes); the chat keeps display text, so a restart, a restored backup or a forked chat ends it. `respond()` claims the card before anything can wait, then compares the value again: a changed one answers 409 with a fresh card, a second click gets the first result. A waiting card is replaced only by a card about the same thing. `amendProofBudget()` needs `userInitiated: true`, the approved revision, an unchanged export and whole numbers between what is used and `PROOF_LIMITS`; it writes one note in the gate's details and leaves the contract, its files, the state, the verdict, the exceptions and the counts alone. Gate rows are written only by the audited `setGate()` callers.
- Safe-Wrapper: `createAppActions().respond()` in `server/app_actions.mjs` + `amendProofBudget()` in `server/production_gate.mjs`

### ACT-04: What the Queen is told is small, live and free of secrets
- Applies-To: server/app_actions.mjs, server/orchestrator.mjs, server/context_meter.mjs
- Guard: app_actions:bounded-honest-context
- Rule: The index takes at most 600 bytes and goes out once per session (`queenCtxHash.app`); an unrelated turn of a warm chat gets 0 bytes. Live values are added to the end of the prompt only for settings the user named, at most 2,400 bytes, one flat line each with section names defused, and the context meter reserves both amounts (CTX-03). A key is only ever `set` or `not set`; sign-ins, paths and addresses never appear. There is at most one `APP_LOOKUP` follow-up per turn, and it only reads.
- Safe-Wrapper: `appActionLine()` + `liveBlock()` in `server/app_actions.mjs`

### ACT-05: A card says what really happened
- Applies-To: server/app_actions.mjs, web/app_action_card.js
- Guard: app_actions:honest-result
- Rule: Every word on a card is written by the server and escaped. "Applied" needs a read-back of the live value; an error with the old value in place says "Nothing changed"; anything else is "unclear" with a "Check result" button and no automatic retry. Undo exists only where an entry allows it (never for END NOW) and only while the live value is still the applied one.
- Safe-Wrapper: `runApply()` + `runUndo()` in `server/app_actions.mjs`

## Mechanism: Media Studio

Storyboards, prompts, a reel and three ways to make a picture or clip: by hand on a website, on this PC, or with one paid
click. Money, the graphics card and the user's sign-in are the three things this panel must never get wrong.

### MED-01: A paid run needs one click bound to one exact request
- Applies-To: server/media_spend.mjs, server/media_studio.mjs, server/provider_higgsfield.mjs, server/mcp_http_client.mjs, web/media_studio.js
- Guard: media:paid-needs-bound-click
- Rule: The only paid call is `higgs.submit()` inside `submit()`, and it stands behind `gate.consume()`. An approval is random, kept in memory, valid for 2 minutes and used up before anything is sent, whatever happens next. It belongs to the session of this app start and to one sign-in, and it is bound to account, project, shot revision, provider, tool, model, settings, prompt, reference hashes, a quantity of one and the price shown; an edit, a restart, another account or another price voids it. The run is saved before the request leaves, with no wait in between, and in the same step in which it leaves the sign-in and a stop are checked once more. A run counts as "not started" only when the request never left; every other failure, a refusal included, becomes `unknown`: it is never sent again, never batched, and nothing falls back from a free way to a paid one. While an unclear run is open, no second one starts in any project; the error names the project, and the user can check or close it. A tool that cannot promise exactly one result is not offered, and the price question carries no id of this PC. The text says "Uses credits via MCP", never "free" or "unlimited".
- Safe-Wrapper: `createSpendGate()` in `server/media_spend.mjs` + `callOnce()` in `server/mcp_http_client.mjs`

### MED-02: One lease owns the GPU
- Applies-To: server/gpu_lease.mjs, server/index.mjs, server/media_studio.mjs, server/comfy_bridge.mjs
- Guard: media:one-gpu-lease
- Rule: A Media Studio GPU job runs only while it holds the one lease: look and reserve in one step, check the hardware, look again, then hold. The lease id is in `orchestrator.heavyWorkers`, so heavy bees and proof pictures see it; the local picture generator (`pictureCheck()`) and GPU or local-model bees (`leaseGuard()`, before and after the hardware check) ask it directly, also when "one heavy task" is off. A job is on the books before its first wait, so END NOW reaches the preparation too. `jobRegistry.stopAll()` and `activeCount()` include media jobs, so END NOW, Wind Down, updates and shutdown reach them. Work that runs on the processor takes no lease. A picture batch holds one lease from its first picture to its last and makes one picture at a time; Stop and END NOW end the running picture and drop the rest, and only the engines of this PC can be batched. The local picture generator works under that lease only through `lend()`. A stopped local picture or upscaling keeps the lease until its program has really ended, however long that takes.
- Safe-Wrapper: `createGpuLease()` + `pictureCheck()` + `leaseGuard()` in `server/gpu_lease.mjs`

### MED-03: Sign-in by public client document and fixed loopback callbacks
- Applies-To: server/mcp_oauth.mjs, server/mcp_http_client.mjs, server/provider_higgsfield.mjs, docs/oauth/higgsfield-client-metadata.json, .github/workflows/pages.yml, scripts/publish_release.mjs
- Guard: media:oauth-cimd-loopback
- Rule: The client id is the address of `docs/oauth/higgsfield-client-metadata.json`, built from `DEFAULT_REPO`; that file, `CALLBACK_PORTS` and the published page always agree, and renaming the repo or account breaks every sign-in. There is no client registration code. The callback listens on `127.0.0.1` on one of the five listed ports, answers `GET /callback` only, for 5 minutes, with PKCE S256 and a single-use 256-bit state compared in constant time before the code is used. Every address from discovery must be https on an allowed host, redirects are never followed, and the workflow copies exactly that one file. A saved address is checked again before a token goes there, a late answer of an older attempt changes nothing, and a sign-out Higgsfield did not confirm says so. `HIGGSFIELD_CONNECT_ENABLED` (or `HIVEMIND_HIGGSFIELD_CONNECT`) switches the card, the `higgsfield/*` routes and the release check off together.
- Safe-Wrapper: `createMcpOAuth()` in `server/mcp_oauth.mjs` + `clientMetadataPreflight()` in `scripts/publish_release.mjs`

### MED-04: Sign-in tokens stay sealed
- Applies-To: server/keystore.mjs, server/mcp_oauth.mjs, server/runners.mjs, server/index.mjs
- Guard: media:tokens-sealed
- Rule: Tokens are saved only as the named entry `higgsfieldOAuth` (at most 16 KiB) of the encrypted key store. A new or refreshed token is saved first, then given to the output scrubber through `refreshSecrets()`, and only then used; `scrubSecrets()` and `secretValues()` both know it. Two callers share one refresh, so a rotated token is never used twice. A token never appears in a log, another file, an answer to the window or a bee's text.
- Safe-Wrapper: `setBlob()` in `server/keystore.mjs` + `signInSecretsOf()` in `server/mcp_oauth.mjs`

### MED-05: Bees get no paid tool server
- Applies-To: server/paid_mcp.mjs, server/runners.mjs, server/extensions.mjs, server/media_routes.mjs
- Guard: media:bees-cannot-spend
- Rule: `PAID_MCP_HOSTS` is the one list, matched by the host of a server's address in every spelling the CLIs use; a `paid: true` mark or the word "higgsfield" in the name or command counts too. Every Claude run refuses `mcp__higgsfield` and each configured server on that list, wherever it was registered; the bridge never copies one to another CLI. Media routes refuse bee tokens, need the window's own token in the header for any change, and are not part of `/remote/*` or the Queen's tools; the `higgsfield/*` ones answer 403 unless the desktop sign-on is known to be on. Other CLIs are only searched: a server that Royal-Swarm cannot block there is named under Connections, together with the plain limit that a bee with a command line can start a signed-in program by itself.
- Safe-Wrapper: `paidDenyList()` in `server/extensions.mjs` + `isPaidMcpDef()` in `server/paid_mcp.mjs`

### MED-06: Files by id, references in the backup, renders counted
- Applies-To: server/media_store.mjs, server/media_routes.mjs, server/backup_sync.mjs, server/db_store.mjs
- Guard: media:assets-by-id-and-counted
- Rule: Files live in `media-library/<project>/refs` and `/renders`, never in `attachments/`. A path enters only through the file picker route and is checked for network folders, its real location, its type by content and its size; everything else names a file by asset id. The only other paths are the locations of FFmpeg and of the upscaler. Before every read, write, copy and delete, in a backup and in a restore, a folder that is a link to another place is refused. A file that a shot or the Bible uses in any way cannot be deleted. A backup carries `refs/` up to its cap through collect, encode, decode, restore and staging, each with path checks. `BACKUP_MEDIA_RENDERS` leaves renders and staging out, and the backup says how many files and bytes that is and where they are. A reference that is left out, damaged or refused is named with its reason, in the backup and in the restore.
- Safe-Wrapper: `importPickedFile()` in `server/media_store.mjs` + `collectMediaFiles()` in `server/backup_sync.mjs`

### MED-07: Local engines are this PC only, bounded and stoppable
- Applies-To: server/comfy_bridge.mjs, server/comfy_templates.mjs, server/media_ffmpeg.mjs, server/media_upscale.mjs, server/media_studio.mjs
- Guard: media:local-engines-bounded
- Rule: ComfyUI is reached on a loopback address only, on a click, and never started, installed or probed at startup; file names it sends are checked and sizes are counted while the file arrives. A workflow is checked against what the running ComfyUI lists (`/object_info`) before it is queued and before it takes the GPU; missing nodes, model files and checkpoints are named in plain sentences with the folder they belong in, and a template that cannot run is not offered. The built-in templates use ComfyUI's own nodes only and assume no kind of graphics card. Custom nodes need a second yes because they run code, and video workflows are called experimental. Royal-Swarm waits for an empty queue and interrupts only its own job id. FFmpeg gets arguments without a shell, encodes on the processor unless MED-10 applies, is watched for 60 s without progress, has a largest output size, is stopped with its whole process tree and writes to a temporary file first, which is removed when it cannot join the library. A location for FFmpeg is a full local path or it is not saved. "Resize" is never called upscaling, and a draft voice never uses the paid voice engine; a voice of this PC is chosen first, and the online one says where the text goes. The upscaler and its model files are not part of Royal-Swarm: they are downloaded only by a click that names the licence note on the screen, from one fixed address, and unpacked only when size and SHA-256 match. A new upscaler download replaces the old folder only after it is complete, and puts the old one back when that fails. A batch asks ComfyUI for its models at the click, and takes an engine only as plain text.
- Safe-Wrapper: `createComfyBridge()` in `server/comfy_bridge.mjs` + `checkWorkflow()` in `server/comfy_templates.mjs` + `createMediaFfmpeg()` in `server/media_ffmpeg.mjs`

### MED-08: Loaded on first open, drawn in the page, hands off by hand
- Applies-To: web/media_studio.js, web/app.js, web/styles.css, web/flex_tree.js, server/media_studio.mjs
- Guard: media:lazy-inflow-handoff
- Rule: `web/media_studio.js` is imported when the panel is first shown, with one shared import and a retry after a failure; its reference stands before `createDock()` because a saved layout can show it during the first drawing. An answer for another project, or one that is older than the last save, is dropped, a live update waits while the user types, draws, clicks or watches, and hiding the panel stops its players. Every action keeps its own busy mark and gives its button back however it ends, waits for the last edit before it sends a shot on, and stays with the shot, chat and project it was started in. The prompt and every way to send it are visible at 1440 x 900 without scrolling. A tool whose check failed has no button. `.med` CSS rules are single lines without sideways scrolling, hover blur or layer hints. A browser handoff copies the prompt, puts that shot's frames in a folder and opens the page: no script, no typing and no captcha handling on that page.
- Safe-Wrapper: `loadMediaStudio()` in `web/app.js` + `createMediaStudio()` in `web/media_studio.js`

### MED-09: An import shows first, saves only what is ticked, and never overwrites
- Applies-To: server/media_import.mjs, server/media_store.mjs, server/media_routes.mjs, web/media_studio.js
- Guard: media:import-preview-first
- Rule: Characters and scenes come from a project or a chat only after a click, never on a timer, at startup or for a bee. The preview only reads: it writes no row, file or setting, lists every entry with its file and line or its chat message, and ticks nothing by itself. Cancel saves nothing. Confirm needs the id of that preview and saves exactly the ticked entries in one transaction, all or none. It only adds: a name that is taken gets a number behind it, checked again while saving, and an entry that was already there keeps its text, its lock and its revision. Each new entry says where it came from. Lines are read with linear steps, marks count only within the first 400 characters, the 6 MB limit counts bytes on disk before a file is opened, and whatever was left out (files, older messages, the end of a very long message) is named in the preview.
- Safe-Wrapper: `createMediaImport()` in `server/media_import.mjs` + `addImported()` in `server/media_store.mjs`

### MED-10: An export on the graphics card holds the lease and falls back once
- Applies-To: server/ffmpeg_gpu_export.mjs, server/media_studio.mjs, server/media_ffmpeg.mjs
- Guard: media:gpu-export-lease-fallback
- Rule: Video is exported as H.264 or HEVC; AV1 is refused, never replaced by another format. The graphics card is used only when the user chose it, and only while the export holds the GPU lease, which also covers the short test of each encoder; a busy GPU is an answer, not a silent switch. The lease is given back in `finally`. When no encoder works or the encode fails, the same export runs once more on the processor (`libx264` or `libx265`) after the lease is free, and the run says so. A stop or a file that got too large is final.
- Safe-Wrapper: `createGpuExport()` in `server/ffmpeg_gpu_export.mjs`

### MED-11: Kling spends on a click only, and Grok Build never sits in a read-only role
- Applies-To: server/provider_kling.mjs, server/media_studio.mjs, server/media_routes.mjs, server/keystore.mjs, server/paid_mcp.mjs, server/extra_clis.mjs, server/runners.mjs, server/discovery.mjs, server/council_presets.mjs, web/media_studio.js, web/council_settings.js
- Guard: media:kling-click-grok-locked
- Rule: Kling follows MED-01 through the same spend gate: `client.submit()` inside `submit()` is the only paid call, it needs the approval of one click (without one the answer is 403), the approval is used up and the run is saved before the request leaves, nothing waits in between, and it is sent once. The approval is bound to the API key too, so another key voids it. Our run id travels as `external_task_id`: a run whose answer was lost, by a timeout, a server error or a restart, is `unknown`, never "not started", and is looked up under that id with a read-only question (a task without our id is never taken for ours) or closed by the user; while one is unclear, no second one starts. Only a refusal that is certain (`NEVER_STARTED`: bad key, no units, not allowed, content, too many requests, and no 5xx) ends as `failed` with "The generation was not started." Signing out of Higgsfield leaves Kling's runs alone. The price is said in Kling units from the dated price list in the file, and the dollar figure is called approximate and dependent on the plan. What Kling cannot do (length, format, picture type) is an error before the click, never a quiet change. The key is `klingApiKey` in the encrypted key store: tried with a read-only question before it is saved, given to the output scrubber, never in a log, a backup, an answer to the window or the repository. Every `kling/*` route answers 403 to a bee token and to a server without the desktop sign-on; Kling's tool servers count as paid (MED-05). Without a key the website handoff stays as it is. Grok Build has `readOnly: null` until a live test on Windows proves a switch that blocks writes: it is no council seat, is greyed out there with "no verified read-only mode", and gets no read-only task, but it works as a normal bee. Its prompt goes through a private file (`--prompt-file`), it gets no MCP tool, and Royal-Swarm never fetches or runs its installer: a missing Grok is a line of text with the address.
- Safe-Wrapper: `createKlingStudio()` in `server/provider_kling.mjs` + `createSpendGate()` in `server/media_spend.mjs` + `makeSpec()` in `server/extra_clis.mjs`

## Mechanism: Royal-Sky

Royal-Sky lets a person drive other Windows programs by typing or speaking. It can click and type anywhere, so its walls
matter more than its speed. The path of every step is: words, plan, risk check, card, click on Approve, signed ticket,
native check, input. Nothing may skip a part of that path.

### SKY-01: Royal-Sky has no window of its own
- Applies-To: src-tauri/src/royal_sky.rs, src-tauri/src/royal_sky_win.rs, src-tauri/src/lib.rs, web/royal_sky.js, web/styles.css
- Guard: royal_sky:no-overlay-window
- Rule: The numbers, the reticle, the black areas and the cards are drawn by `web/royal_sky.js` inside its panel, over a still picture (GPU-00 / GPU-01). The native half never creates, clips, layers or re-styles a window: no `CreateWindow*`, `RegisterClass*`, `UpdateLayeredWindow` / `UpdateLayeredWindowIndirect` (banned in all of `src-tauri/src`), `SetWindowRgn`, `SetWindowLong*`, `SetParent`, DirectComposition device or second Tauri window, and no Picture-in-Picture in the page. The double-Esc listener is one low-level keyboard hook on a thread with a message queue and no window, on while Approve Each is on and set up again before every step. The mouse is hooked only while a step runs (`execute()`), so a game never has our hook in its mouse. A hook thread nobody waits for ends itself, and `shutdown()` and every `Drop` wait only for a limited time. `SelfHidden`, `Guard`, `HookThread`, `Hook` and `Driving` give back in `Drop` what they took, so a failed step leaves no hook, no thread and no capture setting behind. `WDA_EXCLUDEFROMCAPTURE` is set on our own window only while a picture is taken, and Windows is asked whether it took effect. The cockpit uses no `backdrop-filter` and no `will-change` (GPU-09).
- Safe-Wrapper: `SelfHidden::new()` + `Guard::start()` in `src-tauri/src/royal_sky_win.rs` + `createRoyalSky()` in `web/royal_sky.js`

### SKY-02: Secrets are black before a picture exists
- Applies-To: src-tauri/src/royal_sky.rs, src-tauri/src/royal_sky_win.rs, server/royal_sky.mjs, server/royal_sky_planner.mjs
- Guard: royal_sky:blackout-before-encode
- Rule: `capture()` is the only place that turns screen pixels into a picture. It looks for password fields before and after the grab, starts again when a window moved in between, paints every find `#000000` into the raw pixels with `Frame::blackout()`, and only then calls `to_rgb()` / `encode_png()` or keeps the frame. Password fields get a margin of 4 pixels. Windows of password managers are black as a whole, and so is every window that UI Automation could not read in time or that has a password field without a known place (`not_checked`): unknown counts as secret. Our own window is black too when Windows could not leave it out (`own_window`). Only a plain window with a title bar, without layers and without a shape of its own, is trusted to hide what is behind it (`covers_fully()`), and click-through layers are checked like any other window. A picture that was stopped halfway is neither kept nor shown. A black place is never clicked (`check_drift()`). Pictures stay in memory: never on disk, never in a log, never sent to a model. The planning AI gets the window title and the names of the controls, no picture.
- Safe-Wrapper: `capture()` + `blackouts()` in `src-tauri/src/royal_sky_win.rs` + `Frame::blackout()` in `src-tauri/src/royal_sky.rs`

### SKY-03: Dry-Run first, and a person approves
- Applies-To: server/royal_sky.mjs, server/royal_sky_safety.mjs, server/royal_sky_dsl.mjs, server/royal_sky_routes.mjs, server/index.mjs, src-tauri/src/royal_sky.rs, src-tauri/src/royal_sky_win.rs, web/royal_sky.js
- Guard: royal_sky:dry-run-and-lock
- Rule: There are two modes, `dry_run` and `approve_each`, and none without approval. The mode is never saved: every start and every Resume begins in Dry-Run, where nothing is clicked or typed. `classifyAction()` rates what it does not know as risky. A `high` or `critical` step (payment, sign-in, password field, command line, system tool, code editor or terminal, unknown program or control, administrator window, desktop or taskbar, link, Enter, Send, Delete, dangerous shortcut) has `lock: true`: it is approved alone, by mouse, and neither "approve the rest" nor F8 nor `next()` can take it along. An approval names what the card showed (`sig`) and belongs to one window, one control and one place, so a changed screen asks again. Enter and Tab inside a text become steps of their own, and a password field is never clicked. A voice can switch Dry-Run on, never off. The server then signs exactly one ticket (HMAC-SHA256 with the key of this launch, valid 20 seconds, used once, void after a stop) in `issue()`. `sky_execute()` accepts nothing else, starts no step without a working double Esc, and `execute()` checks the window, its place, its rights (`verify_uipi_target()`, `is_admin()`) and the drift of the picture before the first input. `Aim` compares the picture again after the window came to the front, ends the step when the mouse was moved, and sends the move together with the button or the wheel in ONE batch. Typing asks before every batch whether a password field has the keyboard. Every stop raises `STOP_GEN`: `send()` compares it before each batch with the number the step began with, so a Resume never continues an old step. The page does the same with `held()` around every wait, the server with `still()` in `issue()`. The key `HIVEMIND_SKY_KEY` is read once, deleted from the environment and stripped from every child process (BG-02). Bee tokens and the phone gateway never reach these routes. END NOW stops Royal-Sky too.
- Safe-Wrapper: `SafetyGate.decide()` in `server/royal_sky_safety.mjs` + `issue()` in `server/royal_sky.mjs` + `open_ticket()` in `src-tauri/src/royal_sky.rs`

### SKY-04: Links are https and public, and no new port opens
- Applies-To: server/royal_sky.mjs, server/royal_sky_dsl.mjs, server/royal_sky_safety.mjs, server/royal_sky_planner.mjs, server/royal_sky_routes.mjs, server/index.mjs, src-tauri/src/royal_sky.rs, src-tauri/src/royal_sky_win.rs
- Guard: royal_sky:https-only-no-port
- Rule: `open_url` takes only `https://` links with a public DNS name: no other scheme, login, own port, IP address, local or internal name. "open" or "go to" with an address (`linkRequest()`) is an `open_url` step at once, and an address `validateOpenUrl()` refuses ends there with the reason, whatever else the sentence asks for: the AI is never asked about it. `resolveOpenUrl()` looks the name up right before opening and refuses one that points into this PC or network. That covers the address that is opened. Where the site forwards the browser afterwards is up to the user's browser, so every link is approved alone. `issue()` is the only place that opens a link, and only the checked one. Royal-Sky adds `/api/royal-sky/*` to the existing `127.0.0.1` server behind its launch token; a change needs the token in the `X-Hivemind-Token` header. No Royal-Sky file, on either side, listens on a port, connects anywhere or starts a program.
- Safe-Wrapper: `validateOpenUrl()` + `resolveOpenUrl()` in `server/royal_sky_safety.mjs` + `createRoyalSkyRoutes()` in `server/royal_sky_routes.mjs`

## Mechanism: Artwork Effects

Pictures such as the hive on the start-up splash are flat, but people read them as things with an inside and a front.

### ART-01: Effects that come from inside an artwork are composited behind its front layers
- Applies-To: web/splash.js, web/splash.html, web/assets/splash_hive_*.png, scripts/make_splash_masks.py
- Guard: artwork:inside-light-behind-front
- Rule: Light, bolts and glows that belong inside a picture are never painted on top of it. They are painted on an offscreen layer, cut to the picture's real openings, and whatever stands in front (the crown) is cut out last, before one finished picture reaches the visible canvas. On a solid face only soft, blurred light may show, never a crisp line. An opening is never one flat colour: `drawWalls()` lays its inner wall in front of the light, last inside `ink`. Sparks start in an opening one after the other and taper to nothing, without a round head or a line of even width. On the splash the only call that touches `#elec-canvas` is the one `el.drawImage(out.canvas, ...)` in `drawElectric()`; the gold light and the `.flashbloom` wash leave the crown out too. While a mask is missing no lightning is drawn and the splash never waits for it. The buffers cover the hive only, are made once per size and reused, and never become a window or a permanent GPU layer (GPU-00). After a change to `splash_hive.png`, run `python scripts/make_splash_masks.py`.
- Safe-Wrapper: `drawInside()` + `cutTo()` + `cutAway()` in `web/splash.js`

---

## Mechanism: Data & Isolation

User transcripts, backups, project-scoped drafts, thread sends, and private Browser sessions are protected by explicit
wrappers so async waits, exits, retries, or fallback paths never lose or leak data.

### DAT-01: Compaction never deletes stored messages
- Applies-To: server/state_store.mjs, server/db_store.mjs, server/index.mjs
- Guard: data_safety:non-destructive-compaction
- Rule: Before `setMessages()` replaces a thread's message list with a compacted summary, it appends the FULL pre-compaction transcript as a new snapshot: in SQLite mode to the append-only `compacted_archives` table (`appendCompactedArchive()`, `id INTEGER PRIMARY KEY AUTOINCREMENT`, written outside `writeFullState()`; the thread keeps only `compactedArchiveMeta` `{ count, latestAt }`), in JSON mode to `t.compactedArchive`. Snapshots are never capped, trimmed or deleted: no `.slice(-N)` / `.splice` / `.shift()` on an archive and no `DELETE FROM` / `UPDATE` on `compacted_archives`, so compaction #N keeps the original transcript. Legacy `thread.compactedArchive` arrays migrate once, idempotently, on open (`migrateCompactedArchives()`, schema_version unchanged). `GET /api/threads/:id/compacted-archive` returns EVERY snapshot (`getCompactedArchive()` -> `readCompactedArchives()`). In SQLite mode the new archive row, its count check and the new messages are committed together (`save({ beforeCommit })`), so a failed save leaves no row. Tests never reach the real data: under `NODE_TEST_CONTEXT`, `defaultDataDir()` and `defaultSwarmStatePath()` throw unless `HIVEMIND_DESKTOP_DATA_DIR` / `CLI_SWARM_STATE` name another place.
- Safe-Wrapper: `appendCompactedArchive()` + `readCompactedArchives()` in `server/db_store.mjs`

### DAT-02: Every exit path requests a bounded state flush before force-kill
- Applies-To: src-tauri/src/lib.rs, server/index.mjs
- Guard: data_safety:bounded-shutdown-flush
- Rule: `kill_backend()` invokes `flush_backend_before_kill()` (bounded timeout `POST /api/shutdown` with the launch token) before forcing process-tree termination, and `server/index.mjs` flushes pending state on `POST /api/shutdown`.
- Safe-Wrapper: `flush_backend_before_kill()` in `src-tauri/src/lib.rs`

### DAT-03: Every persistent store is registered in the backup manifest, and backups are complete and verifiable
- Applies-To: server/backup_sync.mjs, server/index.mjs, web/backup_sync_panel.js
- Guard: data_safety:backup-stores-manifest
- Rule: `server/backup_sync.mjs` exports `BACKUP_STORES` (`browser_data.json`, `scheduled_tasks.json`, `workflows.json`, `workflow_runs.json`, `rules.md`, `mcp_servers.json`, `adblock.json`, `cli_watcher_state.json`, `plugins.json`) and bundles/restores them alongside the database, vault, managed attachments and every `plugins-v2/` file (`BACKUP_PLUGIN_DIR`, relative paths validated by `safePluginRelPath()`), staying compatible with v1 / v2 legacy single-JSON backups. Since v2.12.1 `cli_watcher_state.json` is stored in `cache/` (DAT-12) but keeps its plain name as the key in an archive, so older versions can restore a new backup; a restore accepts the plain and the `cache/` key and writes to `cache/`. Copies made before a restore go to `backups/`. Machine-local secrets and config (`BACKUP_MACHINE_LOCAL`: `remote_devices.json`, vault / secrets keys, `machine_local.json`) and disposable per-machine data (`BACKUP_DISPOSABLE`: `hygiene-trash/`, `storage_hygiene.json`, and since v2.5.0 the model catalog cache `models_catalog_cache.json`, MOD-02, and the CLI plugin cache `cli_plugins_cache.json`, PLG-02; since v2.6.0 also `BACKUP_DISPOSABLE_STUDIO`: `studio-snapshots/` and `honey-climb-captures/`, and since v2.9.0 `proof-captures/`, file copies that only mean something on this PC, while the Studio database rows do travel) are never exported nor restored (`NEVER_EXPORTED`). `createEncryptedBackup()` holds the shared `hygieneLock` and first calls `reconcileQuarantineForBackup()`, which moves every still-referenced quarantined attachment back into `attachments/` (every one when the reference scan fails), so a portable backup is never missing a live image. Managed attachments get a generous ceiling (`BACKUP_ATT_MAX_BYTES` >= 512 MiB, an optional smaller `maxAttachmentBytes`); only when it is genuinely hit are the newest files kept first, and every file left out is returned in `skippedAttachments` (with `includedAttachments`) by `createEncryptedBackup()` / `POST /api/backup/export` and shown as a warning by `exportResultHtml()` in `web/backup_sync_panel.js` — never a silent success. The v3 bundle (raw blobs + SHA-256 per file + JSON index) is streamed through `zlib.createGzip()` and the cipher into the file (never `gzipSync`), so a 100+ MB export never blocks the event loop, and restore verifies every blob's SHA-256 before writing it. v2.4.5: `listSyncSnapshots()` is the ONLY caller of `inspectEncryptedBackup(filePath, { useCache: true })`, which reuses an in-memory, bounded digest cache keyed by the resolved path and a nanosecond BigInt fingerprint (`fs.statSync(p, { bigint: true })`: dev, ino, size, mtimeNs, ctimeNs), storing only VERIFIED valid results whose fingerprint is identical before and after the read, revalidating every entry after `DIGEST_CACHE_TTL_MS`, refreshing LRU order on hits and admitting a new entry into a full cache only by evicting an expired one (no thrashing above `DIGEST_CACHE_MAX`), so sync status polls never re-read / re-hash unchanged snapshots. Before reading or caching a candidate, `snapshotEscapes()` rejects symlinks / reparse points (`lstat`) and any file whose canonical `realpath` is outside the canonical sync folder; explicit inspect (`useCache` defaults `false`) and `decryptBackupFile()` (restore) always read and SHA-256 the whole file themselves.
- Safe-Wrapper: `createEncryptedBackup()` + `exportResultHtml()` in `web/backup_sync_panel.js`

### DAT-04: No personal literals in shipped defaults
- Applies-To: server/**, web/**, src-tauri/src/**, scripts/**
- Guard: data_safety:no-personal-literals
- Rule: Shipped code and defaults use neutral values (Stop Work defaults to `17:00`; a stored untouched legacy personal default migrates once on load); `server/`, `web/`, `src-tauri/src/` and `scripts/` never contain the retired personal time default, a hardcoded `C:\Users\<name>`-style user-profile folder outside the generic placeholder allowlist (`user`, `yourname`, `alice`, `bob`, `test`, `example`, `dev`, `admin`, `name`, `me`, `default`, `public`), or the current OS account's user folder; use `os.homedir()` / `%USERPROFILE%` instead. v2.5.0: `models_catalog_cache.json` (`saveOverlayCache()`) and `cli_plugins_cache.json` (`sanitizeCacheForDisk()`) never store a resolved CLI `exePath`, path, env, home folder, token or credential.

### DAT-05: Rules budget keeps project rules first and never truncates silently
- Applies-To: server/extensions.mjs, server/orchestrator.mjs, server/index.mjs, web/settings_modal.js
- Guard: data_safety:rules-priority-cap
- Rule: `RULES_TEXT_CAP` is >= 32,000 chars and worker bees get `WORKER_RULES_CHARS` >= 12,000. `loadRulesText()` allocates space by `RULE_SCOPE_PRIORITY` (project `AGENTS.md` / `CLAUDE.md` first, then the Royal-Swarm `rules.md`, then inherited global CLI rule files) while the text keeps discovery order; whatever does not fit is cut from the lowest-priority files and replaced by an explicit `rulesTruncatedMarker()` line (`…[rules truncated: N chars omitted from <file>]`), and the cut files are returned in `omitted`. Workers re-fit the same sections by priority through `workerRulesText()` (never a head slice of the joined text). `GET /api/rules/global` returns `omitted` and Settings shows the `rulesTruncatedBadgeHtml()` badge (`data-rules-truncated`) whenever anything was cut.
- Safe-Wrapper: `fitRulesSections()` in `server/extensions.mjs` + `workerRulesText()` in `server/orchestrator.mjs`

### DAT-06: Routine saves write changed rows incrementally
- Applies-To: server/state_store.mjs, server/db_store.mjs, server/index.mjs
- Guard: data_safety:incremental-sqlite-writes
- Rule: In SQLite mode a routine save never deep-clones the whole state or calls `writeFullState()`: `addMessage()` writes ONE message row + ONE thread header row (`this.saveRows({ messages: [[threadId, msg.id]], threads: [threadId] })`), `upsertWorker()` writes only that worker's row (immediately on a status transition via `saveRows()`, debounced via `scheduleRows()` for streaming ticks, plus `pruneWorkerRows()` when the history cap drops records), `updateMessageMeta()` / `updateThread()` / `setThreadSuggestion()` write just their row, and single-key setters (`setPlanRun()`, `setQuotaPaused()`, work timers / context / safety settings) write one `kv` row via `upsertKvKey()`. `StateStore` tracks `dirtyMessages` / `dirtyThreads` / `dirtyWorkers` / `dirtyKv` / `dirtyFull`; `persistDirty()` writes all pending rows in ONE small transaction through `writeRowsIncremental()` (`appendMessageRow()`, `updateThreadMetaRow()`, `upsertWorkerRow()`, `pruneWorkerRows()`, `upsertKvKey()` in `server/db_store.mjs`, identical payload shape to `writeFullState()`), falls back to one whole-state `save()` when a full write is already due or a row is missing, and keeps failed rows pending. `writeFullState()` stays ONLY for bulk changes through `save()` (compaction, thread / project deletion, restore, migration). `flush()` (DAT-02 `POST /api/shutdown`, `close()`, tests) writes a due full save or every pending row synchronously, so nothing is lost on quit.
- Safe-Wrapper: `saveRows()` / `scheduleRows()` / `persistDirty()` in `server/state_store.mjs` + `writeRowsIncremental()` in `server/db_store.mjs`

### DAT-07: Browser data writes are compact, debounced and flushed on exit
- Applies-To: server/browser_store.mjs, server/index.mjs, web/browser_data.js, web/browser_panel.js, src-tauri/src/native_browser.rs
- Guard: data_safety:browser-store-debounced
- Rule: `browser_data.json` is written as compact `JSON.stringify(data)` (never pretty-printed). Explicit user actions (bookmarks, history / download deletes, imports, settings, Google profile changes) save at once; history visits go through the `.unref()`'d `scheduleSave()` debounce (`BROWSER_SAVE_DEBOUNCE_MS`), and `flush()` writes anything pending on `POST /api/shutdown`, server `close()` and before a backup export. Downloads reach disk only when new or on a state change in `DOWNLOAD_PERSIST_STATES` (never on a `progress` tick); `web/browser_data.js` posts only `shouldPersistDownload()` states and coalesces a page load's title + loaded visits through `createVisitCoalescer()`, and `wire_download_operation()` throttles live progress events with `download_progress_due()` (`DOWNLOAD_PROGRESS_MIN_INTERVAL_MS` = 250) while state changes always go out at once.
- Safe-Wrapper: `scheduleSave()` + `flush()` in `createBrowserStore()` + `download_progress_due()` in `src-tauri/src/native_browser.rs`

### DAT-08: State refreshes are slim and sequence-guarded
- Applies-To: server/state_store.mjs, server/index.mjs, web/app.js, web/state_refresh.js
- Guard: data_safety:compact-state-sequence-guard
- Rule: `web/app.js` `refreshState()` numbers every request with `stateRefreshSeq.next()` before its `await` and drops any response whose number is not newer than the last applied one (`stateRefreshSeq.accept(reqSeq)`), so an older, slower `/api/state` never overwrites a newer snapshot. It requests `compactStateUrl(openThreadIds())` (`?compact=1&threadId=<open thread ids>`): `store.compactSnapshot()` ships full `messages[]` only for the open threads (main chat, chat panes, side preview), a `compactMessageTail()` (newest messages + every permission / choice card among the newest 40) plus `messageCount` for every other thread, and only the first output line of older finished bees (`compactWorkersForState()`, `outputOmitted`); the bee inspector loads the full record on demand from `GET /api/workers/:id` (`loadWorker`). A thread whose list is not complete (`threadMessagesLoaded()`) is never rendered or indexed partially: `renderChat()`, chat panes and the side preview show a loading row and fetch it through `ensureThreadMessages()` (`GET /api/threads/:id/messages`). Bare `GET /api/state` stays the full, backwards-compatible payload.
- Safe-Wrapper: `createRefreshSequencer()` + `compactStateUrl()` in `web/state_refresh.js` + `compactSnapshot()` in `server/state_store.mjs`

### DAT-09: Backup hygiene is bounded, deny-listed first and validated
- Applies-To: server/storage_hygiene.mjs, server/backup_sync.mjs, server/state_store.mjs, server/db_store.mjs, server/index.mjs, web/storage_panel.js, web/settings_modal.js
- Guard: data_safety:bounded-backup-hygiene
- Rule: `server/storage_hygiene.mjs` is ONE single-flight async coordinator on the main thread (`fs.promises`, `setImmediate` every 25 files, the live SQLite connection, no extra Worker) that shares ONE `hygieneLock` with `server/backup_sync.mjs` (export, restore and staged restore), so cleanup never overlaps them, and never runs on shutdown (`hygiene.stop()` in `close()` and `POST /api/shutdown`, DAT-02). The weekly pass is one `.unref()`'d timer (first check after startup settles, then weekly, persisted `lastAutoRunAt`), skipped while bees, chat import, an export / restore or an update run. Backup pruning runs the hard deny-list FIRST (`BACKUP_DENY_EXACT` / `BACKUP_DENY_PATTERNS`: `hivemind.db` + `-wal` / `-shm`, `hivemind.db.last-good.bak`, `state.json`, `*pre-v2-backup*`, `*.corrupt*`, `*.repair*`, `v2_migrated.marker`, staged restores, `*.hmdbackup`), then only the anchored grammars in `<dataDir>` itself, `backups/` and `backups/legacy/` (DAT-12; each non-recursive and pooled together, regular files, no symlinks / reparse points, realpath inside `<dataDir>`): DB pool `/^hivemind\.db\.[\w.-]+\.bak$/`, `/^hivemind\.db\.bak-[\w.-]+$/`; State pool `/^state\.backup\.[\w.-]+\.json$/`, `/^state\.json\.bak[\w.-]*$/`; anything else is report-only. Each pool independently keeps everything younger than 14 days PLUS at least the 3 newest VALIDATED copies (ranked by `max(birthtimeMs, mtimeMs)`; DB copies open read-only and pass `PRAGMA quick_check` with the expected tables, JSON copies parse into `{ threads: [], settings: {} }`; invalid copies never count), and `-wal` / `-shm` sidecars go with their backup as one unit. Royal-Swarm's own backup writers call `enforceBackupRetention()` (writer-side cap), which honours the initial gate: nothing historical is pruned until one explicit manual Preview → Clean (`autoCleanBackups` defaults `false`, then follows the user's toggle). `hivemind.db.last-good.bak` is refreshed weekly when healthy through `VACUUM INTO` an owned temp file + quick_check + atomic rename. The legacy `browser-profile/` folder is a manual-only, confirmed row matched by exact name equality (never `startsWith`, so `browser-profile-native/` is untouchable) and moved into the quarantine first.
- Safe-Wrapper: `analyzeBackups()` + `enforceBackupRetention()` + `hygieneLock` in `server/storage_hygiene.mjs`

### DAT-10: Attachment GC is fail-closed, tripwired and self-healing
- Applies-To: server/storage_hygiene.mjs, server/state_store.mjs, server/db_store.mjs, server/index.mjs, server/chat_import.mjs, server/backup_sync.mjs, web/storage_panel.js
- Guard: data_safety:attachment-gc-safe
- Rule: Attachment GC is opt-in (`autoCleanAttachments` defaults `false`). `StateStore` captures `bootProvenance` (`bootProvenanceOf()`) BEFORE defaults or auto-repairs run; an empty / missing database, a corrupt or missing state file, a last-good fallback, any record repair or a failing live `quick_check` disables attachment GC (temp cleanup still runs). `collectAttachmentRefs()` unions every managed attachment name (`/api/attachments/<file>` links and bare owned names) across the dirty in-memory `store.state`, the persisted SQLite `messages` / `threads` / `workers` / `kv` payloads, the RAW `compacted_archives.payload` rows (`scanCompactedArchivesRaw()`: strict `JSON.parse` per row, never `readCompactedArchives()`, which masks malformed rows as `[]`), JSON-mode `state.json` and the JSON side stores; any malformed row or query failure throws and aborts the sweep (fail closed). Only owned regular files (`img_`, `imp_`, `gen_`, `brw_`, `wiz_`) in `<dataDir>/attachments/` that are unreferenced and >= 7 days old are eligible; a reused content-addressed `imp_<hash>` is touched with `utimes`. An automatic sweep aborts (notice + manual preview required) when more than 50% of >= 20 attachments look orphaned. Nothing is unlinked during a sweep: files move into `<dataDir>/hygiene-trash/attachments/<runId>/` for 30 days; `GET /api/attachments/<file>` restores a quarantined file atomically, serves it and latches `autoCleanAttachments` off with a visible notice; the working folders of the Guided Project Creator and the local image generator (`attachments/wiz_stage_*`, `attachments/limg_stage_*`, never a link) count as temp files and are removed 24 hours after a crash left them behind; "Empty quarantine now" needs an explicit confirmation and re-checks references per file right before the final unlink. `GET /api/storage/summary` returns the exact breakdown (`reclaimableBytes`, `quarantinedBytes`, `protectedBytes`, `freedBytes`) plus a server-issued `planId` (10-minute TTL); `POST /api/storage/clean { planId, categories, action }` takes paths ONLY from that server-side plan (never from the client) and revalidates every file right before acting.
- Safe-Wrapper: `collectAttachmentRefs()` + `scanCompactedArchivesRaw()` + `createStorageHygiene().clean()` in `server/storage_hygiene.mjs`

### DAT-11: The Guided Project Creator writes only new folders and copies only its own images
- Applies-To: server/project_wizard.mjs, server/method_architect.mjs, server/v2_routes.mjs, server/index.mjs, web/project_wizard.js, web/method_step.js
- Guard: data_safety:wizard-scaffold-confined
- Rule: `validateTargetDir()` runs before anything is written and judges both the typed path and the real path of its deepest existing folder: relative, `..`, network, device and drive-root locations, system / AppData / credential folders, Royal-Swarm's `dataDir` and any existing folder that is not empty are refused. `checkTarget()` also refuses a folder that already is a project, even an empty one, and `scaffold()` checks that again right before `addProject()`, so an existing Studio setup is never overwritten. Files are written with the `wx` flag, and a failed scaffold removes only what it created. An approved picture is a bare file name (`ATTACHMENT_NAME_RE`) read through `readConfinedImage()`: no links, real path inside `<dataDir>/attachments`, size cap, magic bytes. `readConfinedImage()` judges the text of a path before any file call, because a model can print `//host/share/x.png` and even `lstat` would contact that host. A concept run works in its own staging folder and its prompt never names the attachments folder, and a picture named in the reply is taken only from that staging folder or Antigravity's own `brain` folders. Closing the dialog cancels a seat run and an image API call alike, and nothing is saved afterwards. Git goes through `git()` with a per-command identity, no hooks and no signing; `add` runs only when the new folder has its own `.git`; nothing is ever pushed and no global setting changes. The wizard starts AI work only from the questions, concept and method routes, and refuses it under END NOW and WIND DOWN. The method route (`investigateMethod()`, v2.9.0) is one click that Cancel, Back and closing the dialog stop; its seats are read-only, work in a staging folder with copies of the approved pictures, and answer at most three questions (propose, challenge, one repair). It writes and approves nothing. An approval (`approveMethod()`) is bound to `hashInputs()` of the cleaned answers and the approved pictures by content, and to the hash of the contract; `scaffold()` reads both again before the first file is written and refuses a changed answer, picture or method with 409 `method_approval_stale`. The browser sends the proposal and the user's picks, never a contract: `contractFromProposal()` builds the policy on the server. Without an approval the new project gets an `unresolved` contract with no method and one blocking Wave 0 discovery task; `planned.md` comes from the contract, never from a built-in template. The contract is saved for the new project only (`saveContract()` right after `addProject()`): the wizard never changes the contract of an existing project.
- Safe-Wrapper: `validateTargetDir()` + `readConfinedImage()` + `contractForScaffold()` in `server/project_wizard.mjs`

### DAT-12: The data folder stays tidy and backups never land at its top level
- Applies-To: server/data_layout.mjs, server/index.mjs, server/state_store.mjs, server/db_migrate.mjs, server/storage_hygiene.mjs, server/backup_sync.mjs, server/extensions.mjs, server/media_store.mjs, server/workflows.mjs, server/live_sync.mjs, server/cli_watcher.mjs, server/model_updater.mjs, server/cli_plugins.mjs, server/telemetry.mjs, web/storage_panel.js
- Guard: data_safety:clean-data-layout
- Rule: `server/data_layout.mjs` is the only place that knows where files live inside `<dataDir>`: `context/` (`*_context.md`), `backups/` (every safety copy Royal-Swarm writes, through `backupFile()`), `backups/legacy/` (copies older versions left at the top level) and `cache/` (`CACHE_FILES`, through `cacheFile()` / `readableCacheFile()`). `ROOT_FILES` stay at the top level because the Rust shell, external plugins or the user's rules read them there. `migrateDataLayout()` runs on every start before the staged restore and the state store: it skips `ROOT_FILES` first, looks only at regular files, moves each one on its own (a locked file is skipped and tried again next time) and never replaces an existing file: `moveAll()` lets the system refuse a taken name (hard link, or an exclusive copy on a drive without links), so nothing can slip in between a check and the move, and a taken backup name gets a `dup<n>` suffix. A database copy and its `-wal` / `-shm` / `-journal` move as a whole under one stem or not at all. When a note or cache exists in both places the newer one keeps the name and the older one becomes the ONE rolling `backups/legacy/<name>.prev.bak`. The rolling `hivemind.db.last-good.bak` and `state.json.last-good.bak` go to `backups/` itself, with their sidecars, because recovery still uses them. A `context/`, `backups/`, `backups/legacy/` or `cache/` that is a link, a junction or a plain file is never written through (`ownFolder()`): the move is skipped with a logged line, and new files go to the old top-level place. The only thing it deletes is a write leftover older than 1 hour of one of the app's own files (`OWNED_TMP_RE`), never another `*.tmp-*` file. Readers never assume a move succeeded: a quarantined database (`listBackupNames()`), the last-good copy and every one-time backup (`findBackupFile()`) are looked up in all three places, so a damaged database set aside anywhere still blocks an empty start, and a cache file that could not be moved (`usage_bars_cache.json` included) is read at its old place.
- Safe-Wrapper: `backupFile()` + `cacheFile()` + `contextFile()` in `server/data_layout.mjs`

### DAT-13: The older app's data is copied once and only read
- Applies-To: server/legacy_import.mjs, server/index.mjs, server/state_store.mjs, src-tauri/src/lib.rs
- Guard: data_safety:legacy-data-copied-once
- Rule: The first start copies `%APPDATA%\HivemindDesktop` into `%APPDATA%\RoyalSwarmDesktop` through `importLegacyData()`, before `migrateDataLayout()` and before anything opens the new folder. The copy only reads the old folder: no move, rename, write or delete in `server/legacy_import.mjs` ever names it. At the end `proveCopy()` compares every file and runs `PRAGMA integrity_check` on the copied database, and the marker records the verdict and the list `verifiedFiles` for DAT-14. A file that was already there counts as copied only when it is the same one (same size and the same bytes). `worktrees/` (12 GB and more), `updates/`, trash, logs and rebuildable caches stay behind (`SKIPPED_FOLDERS`); backups are limited to the rolling copies and the newest three. Each file gets its final name only when it is complete, a file that already exists is never replaced, and the database comes last after `PRAGMA quick_check`: while it is missing the next start goes on, and `IMPORT_MARKER` or a database in the new folder means never again, with one exception: a file that was locked is named in `marker.pending`, and every later start tries only those names again (`retryPending()`, once each, at most 10 s, never over an existing file). A database or top-level settings file that cannot be copied stops the start with a plain message instead of opening an empty app. Only the program itself names the old folder (`legacyDataDir()` is null with `ROYALSWARM_DATA_DIR` or an older override), so no test or tool starts a copy. The shell uses the same rule (`legacy_source_for()`), asks the user to close the older app first, and waits `IMPORT_TIMEOUT` instead of the normal health limit.
- Safe-Wrapper: `importLegacyData()` in `server/legacy_import.mjs`

### DAT-14: The older app's folder goes only after its copy is proven
- Applies-To: server/legacy_cleanup.mjs, server/legacy_import.mjs, server/index.mjs
- Guard: data_safety:legacy-cleanup-verified
- Rule: `cleanUpLegacyData()` is the only code that may delete in `%APPDATA%\HivemindDesktop`, and only while `IMPORT_MARKER` says `due` (or `running`, a cleanup that was cut off). There is no recursive delete. It deletes the old database with its sidecars, and the files named in `cleanup.verifiedFiles` one by one, each only when the original still has the size and time it was copied with and the copy still has that size. Then folders that are empty go with a plain `rmdir`. Everything else stays: older backups, logs, `updates/`, a `worktrees/` with anything in it, `LocalImageGen` (the app uses it at that place), links, and whatever was added or changed later. A folder of `SKIPPED_FOLDERS` is not even looked into. `due` needs a database that came from the database itself (not a last-good copy) with `integrity_check` = `ok`, no link that was left out, and an empty `marker.pending`; while files are pending the state is `pending`, and any doubt writes `kept` with the reason and a logged warning: then nothing is touched. The signature of the old database is taken before it is copied, so a write during the copy means `kept`. A marker without a list means `kept`. The cleanup runs after the server listens, so the copied data has been opened once. The folder must be a real one named `HivemindDesktop` beside the new one. A database that is open somewhere stops everything before the first delete, and `running` is saved before it. Files that are still in use are tried again, then at the next start.
- Safe-Wrapper: `cleanUpLegacyData()` in `server/legacy_cleanup.mjs`

### CTX-03: The Context meter honours the active CLI's single-turn byte cap
- Applies-To: server/context_meter.mjs, server/orchestrator.mjs, web/context_widget.js
- Guard: data_safety:context-meter-byte-cap
- Rule: `computeThreadContext()` takes `maxPromptBytes` and packs history under it minus the estimated frame (`estimateFrameBytes()`), exactly like `buildQueenContext()` / `directPrompt()` do, so `trimmedMessages`, `usedTokens` and `needsCompact` stay honest; `byteTrimmed` counts the older messages ONLY the byte cap drops. `orchestrator.threadContext()` passes `cliPromptMaxBytes(this.contextRunHint(thread))`. Whenever `byteTrimmed > 0` the Context pill is at least `warn` and the popover shows `byteCapNote()` (`data-ctx-bytecap`: "N older messages exceed this CLI's single-turn byte cap — compact to fold them cleanly"), so history is never silently dropped behind a green meter.
- Safe-Wrapper: `computeThreadContext({ maxPromptBytes })` in `server/context_meter.mjs` + `byteCapNote()` in `web/context_widget.js`

### CTX-05: Fresh Start archives first, waits for a quiet chat and pins the approved note
- Applies-To: server/fresh_start.mjs, server/state_store.mjs, server/context_meter.mjs, server/orchestrator.mjs, server/index.mjs, web/context_widget.js, web/app.js, docs/WORKFLOW_CONTRACTS.md
- Guard: data_safety:fresh-start
- Rule: `StateStore.setMessages()` archives whenever the first new message is a summary and old messages exist, whatever the length of the new list. With `{ requireArchive: true }` it throws before anything is replaced unless exactly one more archive entry is stored. `draft()` is one fresh read-only run over transcript files in a temporary folder that is always removed (`sweepStalePackets()` takes what Windows still held, at the next start), and secrets leave the text before it is written there. It never touches the chat, a failed or cancelled draft changes nothing, and a missing section is an error. The server adds its own facts and keeps only quotes that stand in the user's own messages character for character; a "The user said:" or "Checked by Royal-Swarm:" line the model wrote is dropped and counted, and so is the end line of the pinned note. A draft answers 409 under WIND DOWN and an update hold. `apply()` runs without an `await` between its checks and the save. It answers 409 when the chat changed after the draft (`sameRevision()`: count, first id, last id), when the chat works or has queued messages, when a Studio job is live, when a card or plan waits for an answer, and under END NOW. The note has the four sections and the 6 KB limit of `docs/WORKFLOW_CONTRACTS.md`. `compactMessages()` carries `meta.freshNote` along whole, outside the bullets and their cap. `freshNoteLines()` puts it near the start of every fresh Queen and Direct prompt, `fitPromptBytes()` never cuts it, the history shows only a pointer to it, and the Context meter counts it once. The nudge shows only while the chat is idle and its size is known. Nothing is written into the project.
- Safe-Wrapper: `createFreshStart()` in `server/fresh_start.mjs` + `freshNoteLines()` in `server/context_meter.mjs`

### CTX-06: Queen Bee opens at most 8 pictures in one turn
- Applies-To: server/queen_pictures.mjs, server/orchestrator.mjs, server/runners.mjs
- Guard: bees:queen-picture-limit
- Rule: One turn over a folder of screenshots can fill the Queen's whole context window. `QUEEN_PICTURE_LIMIT` is 8 full-size pictures per turn. Every fresh Queen session gets `QUEEN_PICTURE_RULE`, and a prompt that names more pictures ends with `queenPictureNote()`, which tells her to hand the rest to read-only scouts. The run itself is watched too, because a prompt alone does not stop a model: `createPictureCounter().note()` sees every picture a CLI reports as opened, and the ninth one ends the run. The chat says so in plain words, that session is never continued, and she starts once more with a fresh one and the list of the 8 she may open. The pictures the user attached to the current message (`attachedPicturePaths()`) are always allowed and never counted; the same picture twice counts once, and what her own sub-agents open does not count. Codex does not report opened pictures, so there only the prompt limits them.
- Safe-Wrapper: `createPictureCounter()` + `queenPictureNote()` in `server/queen_pictures.mjs`

### CTX-07: A Queen session over its ceiling is not resumed again
- Applies-To: server/context_meter.mjs, server/state_store.mjs, server/orchestrator.mjs, server/studio.mjs, server/index.mjs, web/context_widget.js
- Guard: bees:queen-session-ceiling
- Rule: A resumed CLI session keeps every file, picture and tool result it ever read, and each turn pays for all of it again. After a Queen run `rotateFullSession()` measures the window of the FINAL run alone (never the sum over a retry, never a cumulative total). At `queenSessionCeiling()` (160K tokens, or 65% of a smaller window) `clearCliSessions()` forgets the sessions, and the next turn starts a fresh one from the chat's own history; it stays when a fresh prompt would not be clearly smaller (`QUEEN_SESSION_MIN_SHED_TOKENS`), so a chat that is big by itself never rotates in a circle. The messages are never touched. The reply carries `meta.sessionRotated` through `queenActivityMeta()`, also when its session was ended for too many pictures and no live one replaced it, and `realUsage()` ignores the window of that reply and of everything before it while the totals stay. `clearCliSessions()` puts everything back when the save fails, and then the reply is not marked. The rules sent to a forgotten session count as not sent. The meter tells apart what the session holds besides the chat (`sessionOverheadTokens`); the five segments of its breakdown stay as they are. "Compact now" with nothing to fold clears the session instead.
- Safe-Wrapper: `rotateFullSession()` in `server/orchestrator.mjs` + `queenSessionOverCeiling()` in `server/context_meter.mjs` + `clearCliSessions()` in `server/state_store.mjs`

### CTX-08: Queen Bee reads big files in parts and never loads raw transcripts
- Applies-To: server/queen_reads.mjs, server/runners.mjs, server/orchestrator.mjs, server/context_meter.mjs
- Guard: bees:queen-read-limits
- Rule: One read of a raw CLI transcript (`.jsonl` under `.claude/projects` or `.codex/sessions`) or of a whole big file stays in the Queen's session and is paid for on every later turn. Every fresh Queen session gets `QUEEN_READ_RULE`. A Claude Queen run also gets `queenDenyRules()` in its one `--settings` argument (hooks stay off, and a `Read(...)` rule stops a Grep over the same file too, so there is no `Grep(...)` entry) and `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS` = `QUEEN_READ_MAX_TOKENS` (12,000), unless the user set that variable. `runProvider()` asks for this with `queenReads` for role `queen` alone; bees read as before, and pictures are not changed by the limit. The other CLIs have no such rules, so `createReadWatch()` watches their runs: a tool that loaded a transcript, or a Codex command on one that printed at least `TRANSCRIPT_MIN_BYTES`, makes `rotateFullSession()` give the session up at any size (`transcriptRead`), with `reason: "transcript"` on the reply and a plain notice. A read the CLI refused and the reads of a sub-agent do not count. Claude runs are not watched, because Claude Code reports a call it refused like any other. The watch never ends a run.
- Safe-Wrapper: `queenDenyRules()` in `server/runners.mjs` + `createReadWatch()` in `server/queen_reads.mjs`

### CTX-01: Sends and dictation pin their owning thread before awaiting
- Applies-To: web/app.js, web/voice.js, web/capability_picker.js
- Guard: data_safety:thread-pinned-before-await
- Rule: `sendInner()` captures `origThreadId` before `await voice.stopDictate()` and re-verifies `S.threadId === origThreadId` after both dictation stop and `waitPendingAttachments()`, aborting instead of posting into a newly switched thread. It pins `sendThreadId` before posting the message, and a capability-picker card opens for THAT thread; `resolveCapPicker()` sends only to the pinned `origThreadId` (`capPickTarget()` in `web/capability_picker.js` verifies it still exists, else the send is cancelled with a notice) — never re-reading the focused `S.threadId`. v2.4.5: a thread switch made while a send is in flight is deferred, never dropped: `switchDraft()` records the box's owner in `S.draftOwner`, `sendInner()` decides `keepComposer` by `composerOwner()` (so the sent text leaves the sending thread's box), and `send()` / `startPlanRun()` call `settleDraftSwitch()` when they end, so the open thread gets its own parked draft back and the sent text is never left in, or parked over, another thread's draft. The origin check also runs for a null origin (send from an empty New chat / project) and again after the new thread is created; New Chat, project "+" and import move the box through `enterThreadDraft()` → `switchDraft()` before setting `S.threadId`; a capability picker's Cancel restores only into its own thread (the box when `composerOwner()` is that thread, else its parked draft via `restoreCapPickDraft()`) and a successful pick clears the sent text from that thread's parked draft (`clearCapPickParked()`), never touching another thread's box; `openForkedThread(sent, { ownerThreadId })` hands the box to a fork only for the owning main-composer send. Guard sources are read LF-normalized (`readSourceText()` in `tests/guards/_scan.mjs`), so CRLF checkouts never break guard regexes or mutation anchors.

### CTX-02: Per-project drafts, diff comments and New Chat stay project-scoped
- Applies-To: web/plan_panel.js, web/v2_ui_bridge.js, web/app.js, server/index.mjs, server/voice.mjs, server/orchestrator.mjs, web/voice.js
- Guard: data_safety:project-scoped-drafts
- Rule: `web/plan_panel.js` parks unsaved `planned.md` drafts per `projectId` (`parkedDrafts`), and `web/v2_ui_bridge.js` namespaces diff comments through `projectScopedKey()` using the active project scope. A New Chat / standalone chat never inherits the workspace's active project: in `web/app.js` links, permission, Direct model, `loadNotes()`, the notes hand-off thread and `startTerminal()` resolve the project with `currentProjectId()` (never `S.st.activeProjectId` / `activeProject()`), `startTerminal()` sends `noProject: true` when there is none, `loadNotes()` re-runs on every thread switch / New Chat, and `POST /api/terminal/start` in `server/index.mjs` starts an explicit empty / `noProject` request in the home folder instead of `store.state.activeProjectId`. v2.5.2: voice `send_to_queen` requires an explicit valid `threadId` (400/404), with no `voiceThread()` fallback and no `activeProjectId` read in `sendToQueen`, `hiveStatus`, or `handoffNotes`; `projectFor(null)` returns `null`; every `runProvider` launch passes a project path or per-thread `standaloneCwd(threadId)`, and `runProvider` throws on an empty `cwd`.
- Safe-Wrapper: `projectScopedKey()` in `web/v2_ui_bridge.js`

### CTX-04: The project pill links a standalone chat, and never moves any other chat
- Applies-To: web/app.js, web/chat_header.js
- Guard: data_safety:pill-links-standalone-only
- Rule: For a native chat outside every project (`standaloneThread()`: no `projectId`, no `importedFrom`) the top-bar project menu and Add project put THAT chat into the chosen project in place: it stays open, and git, plan, notes, Studio and Files follow. A project chat, an imported chat or no chat only switches through `selectProject()`. `projMenuItems()` is the one source of both `#projMenu` and the mirrored menu, and a failed link after a project was created is reported, never retried by creating it again.
- Safe-Wrapper: `standaloneThread()` + `linkThreadToProject()` + `projMenuItems()` in `web/app.js`

### BRW-01: Browser Data API uses flat POST payloads and re-verifies autofill origin
- Applies-To: web/browser_import_panel.js, web/browser_panel.js
- Guard: browser_privacy:flat-post-and-origin-check
- Rule: Browser Import and Password Vault calls to `api()` pass flat JSON payloads (never `{ method: "POST", body: ... }` double-wrapping), and `autofillLoginById()` re-verifies both active tab id and origin after async secret reveal before injecting credentials.

### BRW-02: Private tabs never fall back to persistent storage
- Applies-To: web/browser_panel.js, src-tauri/src/native_browser.rs
- Guard: browser_privacy:private-tabs-fail-closed
- Rule: Private Browser tabs fail closed whenever the native isolated (incognito) WebView2 surface is unavailable: `loadFront()` returns `false` with a toast for a private tab instead of loading it anywhere else (there is no other engine, BRW-03), and agent browsing never touches a private tab — `handleAgentRequest()` refuses `private` requests / tabs and the native agent commands reject ids in `private_tabs` (`agent_tab_allowed()`).

### BRW-03: One unified native browser engine
- Applies-To: server/browser_engine.mjs, server/index.mjs, server/agent_browser.mjs, web/browser_panel.js, web/browser_home.js, web/app.js
- Guard: browser_privacy:single-browser-engine
- Rule: Royal-Swarm has exactly ONE browser engine: the user's native, signed-in WebView2 Browser in the main window. `server/browser_engine.mjs` keeps only pure URL-policy / prompt helpers and never spawns Chrome / Edge / Brave (no `child_process`, `--headless`, `--remote-debugging-port`, DevTools WebSocket or `createBrowserEngine`); `server/index.mjs` has no hidden-browser routes (`/api/browser/navigate|nav|input|viewport|stream|screenshot|close`) and `browseForAgent()` goes through `agentBrowser.openAndSnapshot()` (SSE `agent_browser_request` -> `POST /api/browser/agent-result`, bounded timeout) with an honest error block when no host answers; `web/browser_panel.js` has no `pictureLoad()`, screencast canvas or "live picture" fallback — a window without the native page (pop-out / plain tab) shows the "lives in the main Royal-Swarm window" notice.
- Safe-Wrapper: `createAgentBrowser().request()` in `server/agent_browser.mjs` + `handleAgentRequest()` in `web/browser_panel.js`

### BRW-04: Agent browser actions stay token-scoped and approval-gated
- Applies-To: server/agent_browser.mjs, server/agent_browser_cli.mjs, server/browser_approvals.mjs, server/state_store.mjs, server/index.mjs, server/runners.mjs, src-tauri/src/native_browser.rs, web/app.js, web/settings_modal.js
- Guard: browser_privacy:agent-browser-gated
- Rule: Bees never receive `HIVEMIND_ACCESS_TOKEN` (BG-02); each CLI run gets its own 32-byte `HIVEMIND_BROWSER_TOKEN` from `mintRunBrowserEnv()` (only `HIVEMIND_BROWSER_*` env keys), revoked when the run ends, and accepted ONLY on `POST /api/agent-browser/action` and `/api/agent-browser/snapshot` (401 on every other route; those two routes accept nothing else). `startRun()` never mints a browser token for a read-only run. `runAction()` asks an approval before any non-`wait` action on a new origin and before every sensitive action (`sensitiveFromRequest()` + the native `needsApproval` preflight). One-time-code / OTP / 2FA fields, consent phrases (`authorize`, `grant access`, `allow access`, `continue as`) and every control on an `is_sign_in_page()` page are the once-only `password` kind in both native checks (`agent_preflight_js`, `AGENT_SUBMIT_JS`) and the server pre-check. `close()` expires waiting cards internally. v2.4.4 approval scopes (`server/browser_approvals.mjs`): `POST /api/agent-browser/approval { approvalId, decision }` takes `allow_once` (this one call only, nothing remembered), `allow_site` (origin: remembered in `settings.browserApprovals.allowedOrigins` + the chat scope; download: `allowedDownloadOrigins`), `allow_always` (the persisted `allowAllOrigins` / `allowAllDownloads` switch) or `deny`; bare `allow` stays compatible (`origin` = `allow_site`, other kinds = `allow_once`). Remembered scopes exist ONLY for `PERSISTABLE_APPROVAL_KINDS` (`origin`, `download`), are normalized / deduped / capped (`BROWSER_APPROVAL_ORIGIN_CAP` = 200), saved as one kv row (`setBrowserApprovals()`, DAT-06) and revocable in Settings › Safety › Agent Browser Permissions (`POST /api/agent-browser/permissions`: toggle off, per-origin revoke, `reset` which also clears in-memory chat approvals via `forgetApprovals()`). `ONCE_ONLY_APPROVAL_KINDS` (`password`, `purchase`) NEVER read the stored policy (`policyAllows()` is always false) and `normalizeApprovalDecision()` answers 400 for `allow_site` / `allow_always` on them, so password typing, sign-in/consent actions and checkout / payment ALWAYS ask `Allow once` / `Deny` every time. Purchase wording outranks a download link in both pre-checks, and a remembered download scope only re-calls the native step after the native preflight itself reported `download`. The native commands `browser_native_snapshot` / `browser_native_agent_action` sit behind `only_host()`, a strict action and key allowlist, `validate_agent_tab_id()` (background `agent-*` tabs only) and `validate_native_browser_url()`, and type with `Input.insertText` / click with real `Input.dispatchMouseEvent`.
- Safe-Wrapper: `createAgentBrowser().runAction()` in `server/agent_browser.mjs` + `mintRunBrowserEnv()` in `server/runners.mjs`

### BRW-05: Watch Agent shows the live agent tab only on a click
- Applies-To: server/agent_browser.mjs, server/index.mjs, web/app.js, web/browser_panel.js, web/watch_agent.js, web/index.html, web/styles.css
- Guard: browser_privacy:watch-agent-click-only
- Rule: Agents always work in their own background `agent-…` tab; `handleAgentRequest()` never switches the tab in front. While a bee's scoped token drives its tab, `runAction()` broadcasts `agent_browser_active` `{ active: true, tabId, url, action, threadId, label }` (`markActive()`, replayed on SSE reconnect via `listActive()`), and revoking the run's token broadcasts `{ active: false, tabId, threadId }` (`endActive()`). The main window shows an in-flow "Watch Agent" pill in `#watchAgentRow` right above `#composerBox` (no absolute / fixed overlay, `transition: none`, GPU-09 / GPU-10) for the current thread; the event only updates the pill, and ONLY a click on it (`watchAgentTab()`) surfaces the Browser (re-docks a popped Browser, keeps a visible docked pane where it is, else `setTab("browser")`) and calls `browserPanel.showAgentTab()`. Closing the agent tab hides the pill.
- Safe-Wrapper: `createWatchAgent()` in `web/watch_agent.js` + `watchAgentTab()` in `web/app.js`

### BRW-07: Agent browser tabs are per-bee isolated, serialized, and cleaned up on exit
- Applies-To: server/agent_browser.mjs, server/orchestrator.mjs, server/runners.mjs, server/index.mjs, web/browser_panel.js, web/browser_tabs.js, web/app.js
- Guard: browser_privacy:agent-tabs-per-bee
- Rule: Origin approvals stay per chat (`browserScope: thread:<id>`), but every bee drives its OWN background tab: `runProvider()` passes `browserTabKey: bee:<workerId>` through `mintRunBrowserEnv()` into `mintToken({ tabKey })`, and `tabIdForRecord()` maps it to `agent-bee-<10 hex>` (`beeTabId()`), so sibling bees in one thread never click, type, navigate or snapshot over each other; chat "open <url>" uses one `agent-chat-<10 hex>` tab per thread (`chatTabId()`), never one global `agent-chat` tab. Every page step on a tab runs through the per-tab async queue `withTabLock()` (approval prompts wait outside it). `DEFAULT_REQUEST_TIMEOUT_MS` (35 s) strictly exceeds `NATIVE_STEP_BUDGET_MS` (load 15 s + settle 0.4 s + snapshot 8 s + screenshot 2.5 s, mirroring the native `AGENT_LOAD_TIMEOUT` / `AGENT_SHOT_TIMEOUT`). When a bee's last token is revoked, `releaseTab()` sends `agent_tab_release` { tabId, threadId } to the host; `releaseAgentTab()` in `web/browser_panel.js` clears the tab's agent lock (`beeTabIds`) and closes it only when `agentTabReleaseDecision()` says nobody is watching it (a tab in front, pinned, playing, or brought to the front by Watch Agent / a click is kept and handed to normal sleep / LRU eviction), and `capIdleAgentTabs()` closes the oldest idle, unviewed agent tabs beyond `MAX_IDLE_AGENT_TABS`. Watch Agent (BRW-05) keeps working per tab id.
- Safe-Wrapper: `withTabLock()` + `tabIdForRecord()` in `server/agent_browser.mjs` + `releaseAgentTab()` in `web/browser_panel.js`

### BRW-06: Browser tabs and popups send a clean Chromium User-Agent
- Applies-To: src-tauri/src/native_browser.rs
- Guard: browser_privacy:clean-chromium-ua
- Rule: Every native Browser tab (`watch_page`) and popup (`guard_popup_webview`) reads its WebView2 default UA through `ICoreWebView2Settings2::UserAgent`, removes ONLY the `Edg/` / `EdgA/` / `EdgW/` / `EdgiOS/` token with the pure `strip_edge_ua_token()` (real `Chrome/<ver>`, `AppleWebKit` and `Safari` tokens kept, single spaces) and applies it with `SetUserAgent`; every tab / popup builder starts with the cached clean UA (`.user_agent(ua)`), which `seed_clean_user_agent()` reads (never writes) from the main window's own WebView2 at start-up, so the first tab is right from its first request and no page is ever reloaded for its UA. This stops "Choose Chrome" / "Download Chrome" / "Try another browser" nags without breaking sign-in. `BROWSER_UX_INIT_JS` additionally hides only Google's browser-download callout (`iframe[name="callout"][src*="ogs.google.com/widget/callout"]`, `div[aria-label*="Choose Chrome"]`, `div[data-promo-id*="chrome"]`) on Google hosts — never results, sign-in or site UI.
- Safe-Wrapper: `strip_edge_ua_token()` + `apply_clean_user_agent()` in `src-tauri/src/native_browser.rs`

### BRW-08: Agent steps are bound to the approved live origin and a live run
- Applies-To: server/agent_browser.mjs, server/index.mjs, web/browser_panel.js, src-tauri/src/native_browser.rs
- Guard: browser_privacy:agent-origin-bound
- Rule: Every non-navigate, non-wait agent step sends `expectedOrigin` (forwarded by `AGENT_ARG_KEYS` in `web/browser_panel.js`) to `browser_native_agent_action`, which checks live `location.origin` via `agent_origin_gate()` / `origin_mismatch()` before `agent_run_step()` runs and returns `{ ok: false, needsOrigin }` on mismatch. Server `runAction()` handles `needsOrigin` (and any snapshot whose live `res.url` moved origins) before `needsApproval`: mutating steps fail closed with 409 (no replay on stale refs), read-only steps re-ask an `origin` approval for the live origin before retrying once, and `pg.url` prefers live `res.url` over cached `pageUrl`. Every request checks `alive()` (`tokens.has(rec.hash) && !signal?.aborted`), `revokeToken()` expires waiting approval cards via `expireApprovalsOf(gone.id)`, and `/api/agent-browser/*` aborts pending approval waits on premature client disconnect (`!res.writableFinished`).
- Safe-Wrapper: `runAction()` in `server/agent_browser.mjs` + `origin_mismatch()` in `src-tauri/src/native_browser.rs`

### BRW-09: Agent tabs never open windows or user tabs
- Applies-To: src-tauri/src/native_browser.rs
- Guard: browser_privacy:agent-tabs-no-popups
- Rule: `.on_new_window()` in `src-tauri/src/native_browser.rs` checks `is_agent_opener(&popup_id)` as its first match arm and returns `NewWindowResponse::Deny`, so background `agent-*` tabs can never spawn desktop popup windows or orphan user tabs.
- Safe-Wrapper: `is_agent_opener()` in `src-tauri/src/native_browser.rs`

### BRW-10: Browser instructions match capability
- Applies-To: server/orchestrator.mjs, server/runners.mjs
- Guard: browser_privacy:browser-hint-parity
- Rule: Resumed Queen context unconditionally pushes `BROWSER_REMINDER` inside `if (resuming) {`, and one shared `browserCliHint()` helper (printing both PowerShell `& $env:HIVEMIND_BROWSER_NODE $env:HIVEMIND_BROWSER_CLI` and Bash `"$HIVEMIND_BROWSER_NODE" "$HIVEMIND_BROWSER_CLI"` forms, with no duplicated raw `"$HIVEMIND_BROWSER_NODE"` literals elsewhere in `server/orchestrator.mjs`) is injected into writable shell-capable runs in `launchWorker`, fresh `runSteered`, and fresh writable `directPrompt`, while skipped for read-only runs and `BROWSER_HINT_SKIP_RUNNERS`.
- Safe-Wrapper: `browserCliHint()` in `server/orchestrator.mjs`

### BRW-11: Only an explicit exit ends monitor fullscreen
- Applies-To: src-tauri/src/native_browser.rs, web/native_view.js, web/browser_panel.js, web/airspace.js, web/app.js
- Guard: browser_privacy:fullscreen-explicit-exit
- Rule: A Browser video leaves monitor fullscreen only through the page itself, the `exit_fullscreen` action, a tab switch / close, or a hide that carries `exitFullscreen: true` (a dialog opened or the Browser panel left the screen). The shell emits `{ kind: "fullscreen" }` BEFORE it resizes the window; a plain hide (menu, notice, drag, lens, tiny stage) that arrives in fullscreen is only remembered (`page_on_screen()`) and applies afterwards. The UI ignores every overlay reason except `modal` while fullscreen, re-sends the stage's place with `refit()` on every change, and never switches the layout profile because a video changed the window's shape. Only the tab in front may fill the monitor (`may_fill_monitor()`).
- Safe-Wrapper: `hide_ends_fullscreen()` + `page_on_screen()` in `src-tauri/src/native_browser.rs`, `FULLSCREEN_EXIT_REASONS` in `web/native_view.js`

### BRW-12: Scripts inside web pages never watch every change
- Applies-To: src-tauri/src/page_dock_init.js, src-tauri/src/page_state_init.js, src-tauri/src/native_browser.rs
- Guard: browser_privacy:page-scripts-stay-light
- Rule: An injected page script never observes `style`. The docking watcher runs for the page's whole life, so on YouTube it never observes a subtree: `page_dock_init.js` watches only the few elements that own a bar plus the `yt-*` page events and `SETTLE_MS` looks. On other sites comment, feed and player changes are ignored and scans that find nothing back off to `SCAN_MAX_MS`. The restore and Google-profile observers in `page_state_init.js` may watch a subtree because they are bounded: they end as soon as they have their answer, at the latest after `RESTORE_WAIT_MS` / 25 s, and every observer-driven layout read (`MutationObserver` and `ResizeObserver` alike) goes through the one `checkSoon()` throttle (`CHECK_EVERY_MS`). One batch looks at each element once per kind of change and at most `MAX_CHECKED` elements; a bigger flood just counts as one change.
- Safe-Wrapper: `startObserver()` + `movesBars()` in `src-tauri/src/page_dock_init.js`

### RMT-01: Remote approvals resolve the exact desktop card, once
- Applies-To: server/remote_gateway.mjs, server/v2_routes.mjs, server/orchestrator.mjs, web/remote_companion.js, web/v2_options_panel.js
- Guard: remote_companion:approvals-bound-to-cards
- Rule: The companion listener keeps exactly the 9 allowlisted `/remote/*` routes (docs/V2_REMOTE_SECURITY_SPEC.md). Every pending permission card (`offerPermissions()` → `notifyPermission({ type: "offered" })`) gets a SHA-256-bound single-use ticket whose `cwd` is a label, never a local path; `respondPermission()` notifies `resolved` so the desktop's own decision retires the ticket. A phone or desktop ticket decision is applied by `applyTicketDecision()`, which `consume()`s an approval with the exact bound spec BEFORE calling `respondPermission()` on that one card. `onAnswer` / `onStop` only resolve a pending choice card / stop a currently working non-Queen bee, and `diffs()` reports repo-relative paths with line counts only (`liveDiffSummary()`), never file contents.
- Safe-Wrapper: `applyTicketDecision()` + `liveDiffSummary()` in `server/v2_routes.mjs`

### RMT-02: Web Push stays opt-in, honest and secret-free
- Applies-To: server/v2_routes.mjs, web/v2_options_panel.js, web/remote_companion.js, web/remote_companion.html
- Guard: remote_companion:web-push-opt-in
- Rule: Opt-in Web Push is off by default (`enabled: false`, checkbox unchecked) and plain LAN mode stays 100% offline polling. Turning it on generates a P-256 VAPID key pair (`generateKeyPairSync("ec", { namedCurve: "prime256v1" })`) saved with file mode `0o600`; the public view never returns the private key or subscription endpoints / keys and reports `delivering: false` with the HTTPS + VAPID + browser-vendor push-service requirements, and the companion page never registers a service worker or calls an absolute URL.
- Safe-Wrapper: `createWebPushConfig()` + `generateVapidKeys()` in `server/v2_routes.mjs`

### RMT-03: Peer sync stays off by default with strict allowlist and token auth
- Applies-To: server/peer_collab.mjs, server/v2_routes.mjs, web/v2_options_panel.js
- Guard: remote_companion:peer-sync-hardened
- Rule: The LAN peer sync listener (`createPeerSyncServer()`) is created ONLY by the user's own `POST /api/v2/peers/sync/start` (never at startup) and binds `127.0.0.1` unless the user ticked the LAN box (`0.0.0.0`); Stop and `v2.close()` call `stop()`, which `closeAllConnections()`. It serves exactly `PEER_SYNC_ROUTES` (`POST /peer/join`, `GET /peer/shared`, `POST /peer/push`); every other method / path (or any query string) is a 404 and a missing / bad / revoked Bearer token is a 401. `/peer/join` is rate-limited (`PEER_JOIN_MAX_ATTEMPTS` per address per minute) before a one-time invite (`crypto.randomBytes`, `PEER_SYNC_INVITE_TTL_MS` = 5 minutes, kept in memory only, compared with `timingSafeEqual`, burned on use) is exchanged for a 32-byte per-peer token whose SHA-256 hash alone is stored atomically (mode `0o600`). Peers only read the plans / notes / thread summaries the user explicitly shared and may push a bounded snapshot of the same kinds (`PEER_PUSH_MAX_BYTES` = the one `PEER_TRANSFER_MAX_BYTES` ceiling, V2M-01); `server/peer_collab.mjs` never imports a shell, the vault, settings, the keystore or the raw database.
- Safe-Wrapper: `createPeerSyncServer()` + `createPeerSyncState()` in `server/peer_collab.mjs`

### V2M-01: Peer sync never truncates or wipes a snapshot, and its listener lifecycle is serialized
- Applies-To: server/peer_collab.mjs, server/v2_routes.mjs
- Guard: v2_modules:peer-sync-transfer-safe
- Rule: Pull, push and the listener share ONE validated ceiling, `PEER_TRANSFER_MAX_BYTES` (2 MiB >= 1 MiB, enough for `PEER_MAX_ITEMS` 50 x `PEER_ITEM_MAX_BODY` 16 KiB even fully JSON-escaped, `PEER_PUSH_MAX_BYTES` = it), so a valid collection never truncates. `peerFetchJson()` refuses (never slices) an oversized reply and never turns bad JSON into `{}`; `syncWithPeer()` returns `{ ok: false, error, status }` on ANY HTTP error, size overflow, parse failure or missing `items` array and calls `receive()` only with a validated array, so the last known-good received snapshot is never overwritten with `[]`; a push that would not fit is refused whole (never silently trimmed), and `/peer/push` 400s a snapshot without `items`. `createPeerSyncServer().start()` coalesces on an in-flight `pendingStart` and `stop()` awaits it, so a Stop during Start always closes the just-bound server (no leak). Re-pairing supersedes old identities: `addRemote()` prunes the received collection of any remote with the same origin or `hostId`, and `redeemInvite()` revokes + prunes older peer ids that joined with the same `clientId` (`pruneSupersededPeers()`).
- Safe-Wrapper: `syncWithPeer()` + `createPeerSyncServer()` in `server/peer_collab.mjs`

### V2M-02: Plugin upgrades are transactional and staged entries match what the frame can run
- Applies-To: server/plugins.mjs, server/v2_routes.mjs
- Guard: v2_modules:plugin-upgrade-transactional
- Rule: `commitInstall()` stages the plugin, validates the staged entry with `pluginEntryStagingError()` (<= `PLUGIN_ENTRY_MAX_BYTES` 512 KiB, an `.html` / `.htm` / `.js` extension, `.mjs` / `.cjs` and top-level `import` / `export` rejected with a clear message because the frame runs one classic `<script>`), then MOVES the working folder to `<id>.bak-<ts>` (never deletes it first), swaps the staged folder in, commits the registry (`recordInstall()` restores the previous in-memory record if the write throws) and only THEN deletes the backup. Any failure during the swap or the registry write restores the backup folder intact; a backup left by a crash is restored (or cleaned once the swap had finished) on the next registry start.
- Safe-Wrapper: `commitInstall()` + `pluginEntryStagingError()` in `server/plugins.mjs`

### V2M-03: Plugin sandbox open() never leaks a message listener
- Applies-To: web/plugin_sandbox.js, web/v2_options_panel.js
- Guard: v2_modules:plugin-sandbox-open-gen
- Rule: `createPluginHost()` keeps a monotonic per-plugin open generation (`openGen` / `bumpGen()`): `open()` takes its generation before awaiting the frame URL and, when a newer `open()` / `close()` / `closeAll()` bumped it meanwhile, returns `{ cancelled: true }` BEFORE mounting a frame or calling `createPluginMessageBridge()`, so concurrent opens never register a duplicate `window` `message` listener.
- Safe-Wrapper: `createPluginHost()` in `web/plugin_sandbox.js`

### V2M-04: CLI probes keep the last good snapshot and updates are verified under one shared per-CLI lock
- Applies-To: server/cli_lock.mjs, server/cli_watcher.mjs, server/v2_routes.mjs, server/runners.mjs, server/index.mjs, web/v2_options_panel.js
- Guard: v2_modules:cli-update-verified
- Rule: `probeCli()` checks `run().ok`: a failed, timed-out or flag-less `--help` keeps the last known-good capabilities and pending diff, sets `probeError` / `probeTimedOut` (persisted, shown in `status()`, retried on the next probe) and never emits an empty-flags diff that fakes a breaking change. v2.5.0: `server/cli_lock.mjs` owns the ONE frozen provider-seat → CLI map `SEAT_TO_CLI` (`claude` / `fable` → `claude`; `gclaude` / `gemini` / `agy` → `agy`; `codex` → `codex`; `opencode`, `cursor`, `grok`, `qwen`, `copilot`, `aider` → themselves; `seatToCli()` strips an `:account` suffix) — no second map (`PROVIDER_TO_CLI`, `gclaude: "claude"`) anywhere in `server/`. ONE `createCliLock()` instance (server/index.mjs) is shared by the runners (`configureCliLock()`), the v2 router and the CLI watcher; its `busy()` normalizes `store.state.workers` (only `working` / `queued` / `launching` / `starting`) and EVERY `runners.listRuns()` record (no status field: presence means active) SEPARATELY. `updateCli()` holds `cliLock.withLock(cliId, { op: "binary-update" })` (no closure-private `updating` Set; released in `finally`) across the install, the post-install re-probe and `persist()`, fails fast with `CLI_BUSY` (HTTP 409) while a bee / run uses the CLI or another mutation holds it, and reports `installExitOk` separately from `versionVerified`: only a re-probed NEW version is `status: "updated"` / `ok: true`; `"unchanged"` and `"unverified"` are `ok: false` (Update Now answers `unchanged` honestly as "already the latest"), then calls `onUpdated(cliId)` to invalidate model / plugin caches. `autoUpdateTick()` counts only verified upgrades in `updated` and lists the rest in `failed`. A run started while an update holds its CLI waits visibly (`waitFree()`, "Waiting for Claude Code update…", up to `CLI_WAIT_TIMEOUT_MS` = 150 s, stoppable) and `spawnWhenCliFree()` re-checks `cliLock.holder()` in the SAME synchronous tick as `spawn()` + `activeRuns.set()` (zero `await` in between). v2.5.0: `waitFree()` checks `signal.aborted` before EVERY `{ ok: true }` (an abort and a release in the same turn still answer `aborted`), `spawnWhenCliFree()` re-checks cancellation (`signal.aborted` / the queued record's `stopped`) and, for a writable run, the LIVE permission (`checkPermission` → `permissionRevalidator()`; the orchestrator's `writablePermissionCheck()`: Direct needs Turbo, bees need a non-Read-Only chat) in that same tick, so a confirmed Stop never lets a queued launch spawn and a chat downgraded to Read-Only while waiting cancels the stale writable launch (`permissionDowngraded`). `GET /api/v2/cli-updates/status`, `POST /api/v2/cli-updates/refresh | update-cli | config | upgrade-pin` consolidate the CLI & Model Updates screen; the legacy `/api/v2/cli-watcher/*` routes keep working.
- Safe-Wrapper: `createCliLock()` + `SEAT_TO_CLI` in `server/cli_lock.mjs` + `probeCli()` / `updateCli()` in `server/cli_watcher.mjs`

### V2M-05: Remote approvals surface failures, prune tickets and coalesce device writes
- Applies-To: server/remote_gateway.mjs, server/v2_routes.mjs
- Guard: v2_modules:remote-approvals-bounded
- Rule: After a phone decision, an `onApprove` / `onDeny` that throws or returns `{ ok: false }` marks the ticket `failed` (`markFailed()`, terminal, never re-decidable) and answers `502 { ok: false, reason: "apply_failed" }` — never a swallowed error behind `ok: true`. `createCommandApprovalStore()` `prune()`s on every create / decide / consume / listPending: stale pending / approved tickets become `expired` and at most `MAX_TERMINAL_TICKETS` (100) settled tickets are kept. The listener passes its already-verified device into `handleRemoteApprovals()` (no second verify per poll), and `createDeviceTokenStore().verify()` writes `remote_devices.json` only when `lastSeenAt` advanced >= `DEVICE_LAST_SEEN_SAVE_MS` (60 s); pair / revoke saves and `stop()` → `devices.flush()` persist the rest.
- Safe-Wrapper: `createCommandApprovalStore()` + `createDeviceTokenStore().flush()` in `server/remote_gateway.mjs`

### V2M-06: Account pool usage stays honest, fresh and monotonic
- Applies-To: server/account_pool.mjs, server/v2_routes.mjs
- Guard: v2_modules:account-usage-honest
- Rule: `finitePct()` returns `null` (unknown) for `null`, `undefined`, blank strings and booleans — never a `Number()`-coerced fake `0 %` — and clamps finite values to [0, 100]. Every freshness default uses the one `DEFAULT_USAGE_FRESHNESS_MS` (30 min; `combineMachineQuotas()` `staleMs` and `MACHINE_STALE_MS`). `createMachineQuotaStore().upsert()` is monotonic (`snap.updatedAt >= existing.updatedAt`): an older snapshot never overwrites a newer one (it returns the kept record with `ignoredOlder: true`). Removing an account deletes its in-memory `usage` entry.
- Safe-Wrapper: `finitePct()` + `createMachineQuotaStore()` in `server/account_pool.mjs`

### V2M-07: Chat import loads the listed transcript, streams the extra importers and reports failed saves
- Applies-To: server/chat_import.mjs, server/index.mjs
- Guard: v2_modules:chat-import-deterministic-bounded
- Rule: Duplicate chat candidates (one id in several folders) are ordered by ONE comparator, `compareCandidates()` (newest mtime, then `canonicalPathKey()` path tie-break), in both `scanImportableChats()` and `loadChat()` (`selectCanonicalCandidate()`; an explicit `file` among the candidates wins), so clicking a listed chat loads that exact transcript. `parseFlexibleTranscript()` feeds records through `createFlexibleFeeder()`, so a one-line JSONL transcript imports its single record. The summary cache key of an OpenCode session includes `openCodeSiblingFingerprint()` (count + newest mtime of its `message/` and `part/` folders and files). The Qwen / Copilot / Aider / OpenCode importers read asynchronously: JSONL and Aider stream line by line (`streamLines()`, yielding), whole JSON documents are read with `fs.promises` and parsed only up to `DOC_JSON_MAX_BYTES` (32 MiB) — no blocking 64 MiB `readFileSync` — and pasted images held in RAM while a log streams share one `PENDING_IMAGE_RAM_MAX` (32 MiB) budget (past it they stay placeholders). `autoImportChats()` reports a throwing final `store.save()` as `ok: false` + `saveError` + `unsaved`, never `imported: N`.
- Safe-Wrapper: `compareCandidates()` + `selectCanonicalCandidate()` + `createFlexibleFeeder()` in `server/chat_import.mjs`
