// Mechanism: Windows & GPU — CSS that would churn compositor layers or stall video (docs/DESIGN_RULES.md GPU-09, GPU-10, GPU-13).
import { fail, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "gpu_css",
  mechanism: "Windows & GPU",
  rules: ["gpu_css:no-hover-layer-churn", "gpu_css:browser-chrome-in-flow", "gpu_css:quiet-when-unfocused"],
};

const RULE_RE = /([^{}]+)\{([^{}]*)\}/g;
const LAYER_PROP_RE = /(?:^|[;{\s])(?:-webkit-)?(?:backdrop-filter|will-change)\s*:/;

/** `selector { body }` pairs whose selector is a :hover and whose body toggles backdrop-filter / will-change. */
export function hoverLayerChurn(css) {
  const clean = String(css).replace(/\/\*[\s\S]*?\*\//g, "");
  const hits = [];
  for (const m of clean.matchAll(RULE_RE)) if (/:hover\b/.test(m[1]) && LAYER_PROP_RE.test(m[2])) hits.push(m[1].replace(/\s+/g, " ").trim().slice(0, 120));
  return hits;
}

/** GPU-13: the only things that may ask for a layer of their own: a card while it is dragged, its drop line, and a season that is on. */
const MOVING = [".mcard.mcard-ghost", ".mcard-drop-bar", ".seasons:not([hidden])"];

/** Layers that stay although nothing moves or blurs. */
export function idleLayers(css) {
  const hits = [];
  for (const m of String(css).replace(/\/\*[\s\S]*?\*\//g, "").matchAll(RULE_RE)) {
    const sel = m[1].replace(/\s+/g, " ").trim();
    const parts = sel.split(/,(?![^()]*\))/).map((s) => s.trim());
    if (/will-change\s*:/.test(m[2]) && !parts.every((s) => MOVING.includes(s))) hits.push(`${sel}: will-change on something that is not moving`);
    if (/backdrop-filter\s*:[^;]*--panel-blur/.test(m[2]) && !parts.every((s) => s.startsWith("body.panel-blur "))) hits.push(`${sel}: panel blur without body.panel-blur`);
    if (/\.chat-head\b/.test(sel) && /backdrop-filter\s*:\s*(?!none)/.test(m[2])) hits.push(`${sel}: backdrop-filter over the 3D head`);
    if (/--bgs-blur/.test(m[2]) && !parts.every((s) => s.includes("[data-bgs-blur]"))) hits.push(`${sel}: picture filter without a blur`);
  }
  return hits;
}

export async function run(ctx) {
  const out = [];
  // the scanner must catch the pattern it guards against
  const probe = ".x:hover { color: red; will-change: transform }\n.y { backdrop-filter: blur(4px) }\n@media (min-width: 1px) { .z:hover{backdrop-filter:blur(2px)} }";
  const css = ctx.list({ under: "web", ext: ".css" });
  if (hoverLayerChurn(probe).length !== 2) out.push(fail("gpu_css:no-hover-layer-churn", "scanner self-test failed: both :hover probe rules must be flagged, the plain one not"));
  else if (!css.some((f) => f.rel === "web/styles.css")) out.push(fail("gpu_css:no-hover-layer-churn", "web/styles.css not scanned"));
  else {
    const bad = [];
    for (const f of css) for (const sel of hoverLayerChurn(f.text)) bad.push(`${f.rel}: ${sel}`);
    out.push(verdict("gpu_css:no-hover-layer-churn", bad, `${css.length} CSS files clean`));
  }

  const styles = ctx.text("web/styles.css") || "";
  const inflow = [];
  if (!/body\[data-tab="browser"\][^{}]*\.ah-panel\s*\{[^}]*transition:\s*none/.test(styles)) inflow.push("web/styles.css: auto-hide panels must use `transition: none` while the Browser tab is visible (body[data-tab=\"browser\"] … .ah-panel)");
  out.push(verdict("gpu_css:browser-chrome-in-flow", inflow));

  const quiet = idleLayers(styles);
  const need = (ok, what) => { if (!ok) quiet.push(what); };
  const src = (n) => ctx.text(`web/${n}`) || "";
  need(idleLayers(".a { will-change: opacity }\nbody.glass .p { backdrop-filter: blur(var(--panel-blur)) }\n.chat-head .b { backdrop-filter: blur(8px) }\n.c::before { filter: blur(var(--bgs-blur)) }").length === 4, "scanner self-test failed");
  need(/toggle\("panel-blur", a\.panelBlur > 0\)/.test(src("customizer.js")), "web/customizer.js: body.panel-blur is set only when the blur is above 0");
  need(["blur", "focus", "visibilitychange"].every((e) => src("window_away.js").includes(`addEventListener?.("${e}", `)), "web/window_away.js: listens to blur, focus and visibilitychange");
  const head = src("honeycomb_head.js");
  need(/const canRun = \(\) => canDraw\(\) && !s\.blurred;/.test(head), "web/honeycomb_head.js: no frame loop while another window is in front");
  need(/if \(hidden \|\| blurred\) \{[^}]*stopLoop\(\);/.test(head.replace(/if \(!s\.awayAt\)[^\n]*\n/, "")) && /if \(canRun\(\)\) drawNow\(\);/.test(head), "web/honeycomb_head.js: stops inside the blur event and draws a fresh picture on return");
  need(/if \(canDraw\(\)\) drawNow\(\);\n    \},\n    start\(\)/.test(head), "web/honeycomb_head.js: a resize redraws the cleared canvas also while unfocused");
  need(/watchAway\(\{[^\n]*onChange: \(\) => \{\n\s*const h = isAway\(\); global\?\.suspend\(h\); for \(const p of panels\.values\(\)\) p\.player\.suspend\(h\);/.test(src("bg_slideshow.js")), "web/bg_slideshow.js: every slideshow stops while the window is away");
  need(/if \(!away\?\.away\) raf = requestAnimationFrame\(step\);/.test(src("seasons.js")) && /away = watchAway\(/.test(src("seasons.js")), "web/seasons.js: no frame loop while the window is away");
  out.push(verdict("gpu_css:quiet-when-unfocused", quiet));
  return out;
}
