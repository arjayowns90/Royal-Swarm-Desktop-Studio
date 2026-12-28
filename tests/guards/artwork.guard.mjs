// Mechanism: Artwork Effects — light that comes from inside a picture is laid behind its front parts (docs/DESIGN_RULES.md ART-01),
// and a flash only adds light to it (ART-02).
// Text checks only; what is really painted where is checked in tests/v112_hive_inner_light.test.mjs.
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

const RULE = "artwork:inside-light-behind-front"; const ADDS = "artwork:flash-only-adds-light";
export const guardMeta = { id: "artwork", mechanism: "Artwork Effects", rules: [RULE, ADDS] };

const SPLASH = "web/splash.js"; const PAGE = "web/splash.html";
/** Every text stands in `src`, in this order. */
const inOrder = (src, ...parts) => { let at = -1; return parts.every((p) => { at = src.indexOf(p, at + 1); return at >= 0; }); };
/** The braces of one function; "" when it is gone, so every check on it fails. */
const body = (src, head) => { const at = src.indexOf(head); const close = at < 0 ? -1 : matchParen(src, src.indexOf("(", at)); return close < 0 ? "" : blockAfter(src, close); };

export async function run(ctx) {
  const out = []; const need = (ok, message) => { if (!ok) out.push(message); };
  const js = stripJsComments(ctx.text(SPLASH) || ""); const page = ctx.text(PAGE) || "";

  // The visible electric canvas gets one finished picture per frame and nothing else.
  const drawing = js.slice(0, Math.max(0, js.indexOf("function noiseBuffer("))); // below that, `el` is an <audio> element
  const uses = [...drawing.matchAll(/(?<![\w.$-])el(?![\w-])(?:\.\w+)?/g)].map((m) => m[0]).sort().join(" ");
  need(uses === "el el el.drawImage el.globalCompositeOperation", `${SPLASH}: only one el.drawImage() may reach #elec-canvas; paint into \`ink\` or \`out\` instead (found: ${uses || "nothing"})`);
  const electric = body(js, "function drawElectric(");
  need(inOrder(electric, "if (!lightReady", "return;", "drawInside(", "cutTo(ink, openCut)", "spillLight(", "lay(out, ink)", "drawCableSnaps()", "drawFront()", "drawSparks()", "cutAway(out, crownCut)", "el.drawImage(out.canvas"),
    `${SPLASH}: drawElectric() must wait for the masks, cut the inside to the openings, and take the crown out last`);
  need(/^\s*if \(flashLevel >= 0\.02\) \{ mirrorInCrown\(\); drawTipFlares\(\); \}\s*$/.test(electric.slice(electric.indexOf("cutAway(out, crownCut);") + 24, electric.indexOf("el.drawImage("))), `${SPLASH}: nothing but the shine on the crown's inner wall and the glow on its tips may be painted after the crown was cut out`);
  const front = body(js, "function drawFront("); need(inOrder(front, 'out.clip(frontAir, "evenodd")', "drawBolt(out, ", "out.restore()") && /frontAir = platePath\(\[[^\n]*CROWN_BAND\]\)/.test(js), `${SPLASH}: bolts outside the hive are drawn under the clip that keeps them off the crown band`);
  const flares = body(js, "function drawTipFlares("); need(flares.includes("out.fill(tipDiscs[i])") && !/\.(?:stroke|arc|fillRect|lineTo)\(|drawBolt|strokePts|glow\(/.test(flares) && (flares.match(/\.fill\(/g) || []).length === 1, `${SPLASH}: on the crown a bolt may only leave a glow inside the fixed tipDiscs, never a line`);
  need(/const cutTo = \(g, mask\) => lay\(g, mask, 1, "destination-in"\);/.test(js) && /const cutAway = \(g, mask\) => lay\(g, mask, 1, "destination-out"\);/.test(js), `${SPLASH}: cutTo() keeps only what the mask covers, cutAway() removes it`);
  const inside = body(js, "function drawInside("); need(inside && !/\b(?:out|fx)\b/.test(inside), `${SPLASH}: drawInside() paints into \`ink\` only`);
  need(!/\bkeepLit\b/.test(js) && /lay\(ink, wallCut, 0\.\d+ \* flash, "source-atop"\)/.test(body(js, "function drawWalls(")), `${SPLASH}: every layer seam floods on a strike (no keepLit clipping) and inner walls lie on the light only`);
  need(/drawWalls\(lx, ly, flashLevel\);\s*\}?\s*$/.test(inside), `${SPLASH}: the inner walls of the openings are laid in front of the light last, or the holes look like flat stickers`);
  const embers = body(js, "function drawSparks("); need(embers && !/\.(?:arc|stroke)\(/.test(embers) && body(js, "function sparkHole(").includes("wait += rand(...SPARK_STAGGER);"), `${SPLASH}: sparks are tapered slivers that leave one after the other, never pins with a round head`);
  need(body(js, "function drawCableSnaps(").includes("out.clip(underHive)"), `${SPLASH}: the cable snap comes out from under the hive, never over its slabs`);
  need(/!masks\.every\(\(m\) => m\.complete && m\.naturalWidth\)\) return;/.test(body(js, "function sizeLight(")), `${SPLASH}: without all masks there is no lightning, never an unmasked bolt`);
  const light = body(js, "function drawLight("); need(inOrder(light, "drawElectric(dt);", "if (lightReady) cutCrownFrom(fx);"), `${SPLASH}: the gold light is cut out of the crown too`);
  need(/\.flashbloom \{[^}]*splash_hive_crown\.png[^}]*mask-composite: exclude;[^}]*\}/.test(page), `${PAGE}: the .flashbloom wash needs the crown mask`);

  // ART-02: a strike overpowers the warm glow with bright bluish-white power and never darkens the slabs.
  const dim = []; const add = (ok, message) => { if (!ok) dim.push(message); };
  add(/--duck:\s*calc\(1 - var\(--flash\) \* \.\d+\)/.test(page) && /opacity\(var\(--duck\)\)/.test(page), `${PAGE}: the warm orange glow must yield via --duck on a strike so the bluish-white surge overpowers it cleanly`);
  add(!/\bSLAB_DIM\b|\bbodyCut\b|\bdusk\(|\bnight\(/.test(js), `${SPLASH}: no slab dimmer, no brown shadow over the slabs and no dark room in a hole`);
  add(body(js, "function drawCrown(") && !/1 - (?:[\d.]+ \* )?flash/.test(body(js, "function drawCrown(")), `${SPLASH}: drawCrown() keeps the crown glint undimmed during a flash`);
  const spill = body(js, "function spillLight("); add(spill && !/\bout\b/.test(spill), `${SPLASH}: spillLight() never lays light over the honey on \`out\`; it is added on #fx-canvas`);
  const adds = body(js, "function addSpill("); add((adds.match(/lay\(g, (?:mist|rim), SPILL_GAIN, "lighter"\);/g) || []).length === 2 && /if \(!lightReady \|\| flashLevel < 0\.02\) return;/.test(adds), `${SPLASH}: addSpill() only adds ("lighter"), and only while a strike is live`);
  add(inOrder(light, "drawElectric(dt);", "addSpill(fx);", "if (lightReady) cutCrownFrom(fx);"), `${SPLASH}: the light on the honey is added to #fx-canvas before the crown is cut out of it`);
  return [verdict(RULE, out), verdict(ADDS, dim)];
}
