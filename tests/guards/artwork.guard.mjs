// Mechanism: Artwork Effects — light that comes from inside a picture is laid behind its front parts (docs/DESIGN_RULES.md ART-01).
// Text checks only; what is really painted where is checked in tests/v112_hive_inner_light.test.mjs.
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

const RULE = "artwork:inside-light-behind-front";
export const guardMeta = { id: "artwork", mechanism: "Artwork Effects", rules: [RULE] };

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
  need(inOrder(electric, "if (!lightReady", "return;", "drawInside(", "cutTo(ink, openCut)", "spillLight(", "lay(out, ink)", "drawCableSnaps()", "drawSparks()", "cutAway(out, crownCut)", "el.drawImage(out.canvas"),
    `${SPLASH}: drawElectric() must wait for the masks, cut the inside to the openings, and take the crown out last`);
  need(/^\s*if \(flashLevel >= 0\.02\) mirrorInCrown\(\);\s*$/.test(electric.slice(electric.indexOf("cutAway(out, crownCut);") + 24, electric.indexOf("el.drawImage("))), `${SPLASH}: nothing but the shine on the crown's inner wall may be painted after the crown was cut out`);
  need(/const cutTo = \(g, mask\) => lay\(g, mask, 1, "destination-in"\);/.test(js) && /const cutAway = \(g, mask\) => lay\(g, mask, 1, "destination-out"\);/.test(js), `${SPLASH}: cutTo() keeps only what the mask covers, cutAway() removes it`);
  const inside = body(js, "function drawInside("); need(inside && !/\b(?:out|fx)\b/.test(inside), `${SPLASH}: drawInside() paints into \`ink\` only`);
  need(/drawWalls\(lx, ly, flashLevel\);\s*\}?\s*$/.test(inside), `${SPLASH}: the inner walls of the openings are laid in front of the light last, or the holes look like flat stickers`);
  const embers = body(js, "function drawSparks("); need(embers && !/\.(?:arc|stroke)\(/.test(embers) && body(js, "function sparkHole(").includes("wait += rand(...SPARK_STAGGER);"), `${SPLASH}: sparks are tapered slivers that leave one after the other, never pins with a round head`);
  need(body(js, "function drawCableSnaps(").includes("out.clip(underHive)"), `${SPLASH}: the cable snap comes out from under the hive, never over its slabs`);
  need(/!masks\.every\(\(m\) => m\.complete && m\.naturalWidth\)\) return;/.test(body(js, "function sizeLight(")), `${SPLASH}: without all masks there is no lightning, never an unmasked bolt`);
  need(inOrder(body(js, "function drawLight("), "if (lightReady) cutCrownFrom(fx);", "drawElectric(dt);"), `${SPLASH}: the gold light is cut out of the crown too`);
  need(/\.flashbloom \{[^}]*splash_hive_crown\.png[^}]*mask-composite: exclude;[^}]*\}/.test(page), `${PAGE}: the .flashbloom wash needs the crown mask`);
  return [verdict(RULE, out)];
}
