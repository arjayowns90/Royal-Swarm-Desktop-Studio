// ART-01: the start-up lightning burns INSIDE the hive. It is seen only through the 26 holes and the 8 gaps between the
// slabs, and the crown always stands in front of it. Only a few thin bolts jump outside, never across the band of the crown.
//   node --test tests/v112_hive_inner_light.test.mjs
// Part 1 reads the three mask pictures. Part 2 runs the real drawing code of web/splash.js on recording canvases that
// remember what was painted where, and then breaks that code on purpose to prove that every bypass is noticed.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const asset = (name) => fs.readFileSync(path.join(ROOT, "web", "assets", name));
const JS = fs.readFileSync(path.join(ROOT, "web", "splash.js"), "utf8").replace(/\r\n/g, "\n");
const between = (s, a, b) => {
  const i = s.indexOf(a), j = s.indexOf(b, i + a.length);
  assert.ok(i >= 0 && j > i, `markers: ${a} ... ${b}`);
  return s.slice(i, j);
};
const table = (name) => JSON.parse(new RegExp(`const ${name} = (\\[[\\s\\S]*?\\]);\\n`).exec(JS)[1].replace(/\/\/[^\n]*/g, "").replace(/,\s*\]/g, "]"));
const HOLES = table("HOLES"), SEAM_HEX = table("SEAM_HEX"), CROWN_WELLS = table("CROWN_WELLS"), CROWN_TIPS = table("CROWN_TIPS"), CROWN_LANES = table("CROWN_LANES"), CROWN_BAND = table("CROWN_BAND");
const inside = ([x, y], poly) => poly.reduce((hit, [ax, ay], i) => { const [bx, by] = poly.at(i - 1); return (ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax ? !hit : hit; }, false);

/** Alpha of an 8-bit PNG with an alpha channel (grey + alpha or RGBA, not interlaced), without any dependency. */
function alphaOf(buf) {
  let o = 8, w = 0, h = 0, bpp = 0;
  const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString("latin1", o + 4, o + 8), data = buf.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); bpp = { 4: 2, 6: 4 }[data[9]];
      assert.ok(data[8] === 8 && bpp && data[12] === 0, "8-bit picture with alpha");
    }
    if (type === "IDAT") idat.push(data);
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? px[dst + i - bpp] : 0, b = y ? px[dst - stride + i] : 0, c = y && i >= bpp ? px[dst - stride + i - bpp] : 0;
      let pr = 0;
      if (f === 1) pr = a; else if (f === 2) pr = b; else if (f === 3) pr = (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[dst + i] = (raw[src + i] + pr) & 255;
    }
  }
  return { w, h, at: (x, y) => px[Math.round(y) * stride + Math.round(x) * bpp + bpp - 1] };
}
const plate = alphaOf(asset("splash_hive.png"));
const [openings, crown, edges] = ["openings", "crown", "edges"].map((n) => alphaOf(asset(`splash_hive_${n}.png`)));
/** [x, y] in plate pixels on the front line of gap i, t from 0 (left end) to 1 (right end) of the flat front face. */
const onGap = (i, t) => { const [, , l, r, y] = SEAM_HEX[i]; return [(l + (r - l) * t) * plate.w, y * plate.h]; };

describe("the masks fit the hive picture", () => {
  test("all three have the size of the plate and never reach outside the artwork", () => {
    for (const m of [openings, crown, edges]) {
      assert.deepEqual([m.w, m.h], [plate.w, plate.h]);
      for (let y = 0; y < m.h; y += 7) for (let x = 0; x < m.w; x += 7) if (m.at(x, y) > 128) assert.ok(plate.at(x, y) > 60, `${x},${y} is on the hive`);
    }
  });

  test("all 26 holes and all 8 gaps are open", () => {
    assert.equal(HOLES.length, 26);
    HOLES.forEach(([x, y], i) => assert.ok(openings.at(x * plate.w, y * plate.h) >= 250, `hole ${i} is open`));
    for (let i = 1; i < 9; i++) {
      for (const t of [0.2, 0.5, 0.8]) {
        const [x, y] = onGap(i, t);
        assert.ok(Math.max(...[-2, -1, 0, 1, 2].map((d) => openings.at(x, y + d))) >= 200, `gap ${i} is open at ${t}`);
      }
    }
  });

  test("the slab faces, the lid and its front edge are closed", () => {
    let points = 0;
    for (let i = 0; i < 8; i++) {
      for (let t = 0.04; t <= 0.96; t += 0.04) {
        const [x, y0] = onGap(i, t), [, y1] = onGap(i + 1, t);
        for (const k of [0.35, 0.5, 0.65]) {
          const y = y0 + (y1 - y0) * k;
          if (HOLES.some(([hx, hy]) => Math.hypot(hx * plate.w - x, hy * plate.h - y) < 20)) continue;
          points++;
          assert.equal(openings.at(x, y), 0, `slab ${i} at ${x.toFixed(0)},${y.toFixed(0)}`);
        }
      }
    }
    assert.ok(points > 300, `${points} slab points checked`);
    for (const t of [0.1, 0.5, 0.9]) assert.equal(openings.at(...onGap(0, t)), 0, "row 0 is the front edge of the lid, not a gap");
    for (const [x, y] of [[440, 80], [420, 110], [500, 115]]) assert.equal(openings.at(x, y), 0, "the lid is solid");
  });

  test("crown metal and rubies are covered, never open, and the air between the points is not crown", () => {
    const spots = [...between(JS, "const CROWN_SPOTS = [", "];").matchAll(/\[([\d.]+), ([\d.]+)[^\]]*?(?:"(\w+)")?[^\]]*\]/g)].map((m) => [m[1] * plate.w, m[2] * plate.h]);
    assert.ok(spots.length >= 8, `${spots.length} metal and ruby spots`);
    for (const [x, y] of spots) {
      assert.ok(crown.at(x, y) >= 240, `crown at ${x.toFixed(0)},${y.toFixed(0)}`);
      assert.equal(openings.at(x, y), 0);
    }
    for (let y = 0; y < plate.h; y += 2) for (let x = 0; x < plate.w; x += 2) if (crown.at(x, y) > 250) assert.equal(openings.at(x, y), 0, `${x},${y}: no opening on the crown`);
    for (let x = 0; x < 480; x += 10) for (let y = 0; y < plate.h; y += 10) assert.equal(crown.at(x, y), 0, "only the crown is in the crown mask");
  });

  test("every tip a bolt may land on is the top of a point of the crown: metal right below it, air above it", () => {
    assert.equal(CROWN_TIPS.length, 5);
    for (const [x, y] of CROWN_TIPS.map(([x, y]) => [x * plate.w, y * plate.h])) {
      assert.ok(Math.max(...[1, 2, 3, 4].map((d) => crown.at(x, y + d))) >= 200, `metal below ${x.toFixed(0)},${y.toFixed(0)}`);
      for (const d of [5, 8, 12]) assert.equal(crown.at(x, y - d), 0, `air above ${x.toFixed(0)},${y.toFixed(0)}`);
    }
  });

  test("the front clip covers every part of the lower rim where the crown mask lets light through, and all lower rubies", () => {
    let soft = 0;
    for (let x = 516; x < 649; x++) {
      let low = 170; while (low > 90 && crown.at(x, low) < 90) low--; // the lower edge of the crown in this column
      for (let y = low - 5; y <= low; y++) { if (crown.at(x, y) > 235) continue; soft++; assert.ok(inside([x, y], CROWN_BAND), `${x},${y} is under the clip`); }
    }
    assert.ok(soft > 300, `${soft} soft rim pixels`);
  });
});

// ---------------------------------------------------------------- the real drawing code on canvases that remember
const DRAWING = between(JS, "// ==== Inner light — masks", "// ---------------------------------------------------------------- animated dripping honey");
const GEOMETRY = between(JS, "// ==== Hive geometry", "// ==== Small maths helpers").replace('window.addEventListener("resize", layout);', "");

/**
 * Runs `frames` strike frames and returns what went wrong. Every canvas carries two marks: `bare` = holds crisp electricity
 * that was not cut to the openings, `onCrown` = something was painted since the crown was last cut out.
 */
function flaws(code, { masksLoad = true, frames = 90, use = null } = {}) {
  const found = new Set(), seen = { shown: 0, goldCut: 0 };
  let made = 0;
  const context = (name) => {
    const g = {
      name, bare: false, onCrown: false, clipped: 0, saved: [], filter: "none", globalAlpha: 1, globalCompositeOperation: "source-over", lineWidth: 1, fillStyle: "", strokeStyle: "",
      canvas: { width: 1, height: 1 },
      paint(kind, wells) {
        if (name === "elec") found.add(`${kind} straight onto #elec-canvas`);
        if (this.globalCompositeOperation === "source-in" || this.globalCompositeOperation === "destination-in") return; // recolours or cuts, adds nothing
        if (!wells) this.onCrown = true;
        // on the finished picture only thin sparks and soft glows may be painted freely; a bolt needs the clip under the hive
        if (kind === "stroke" && this.lineWidth > 3 && !this.clipped) this.bare = true;
        if (kind === "stroke" && name !== "layer") this.bare = true;
      },
      stroke() { this.paint("stroke"); }, fill(p) { this.paint("fill", p?.wells); }, fillRect() { this.paint("fillRect"); },
      clearRect() { this.bare = this.onCrown = false; },
      save() { this.saved.push(this.clipped); }, restore() { this.clipped = this.saved.pop(); },
      clip(p, rule) { this.clipped = 1; if (p?.air && rule !== "evenodd") found.add("the clip around the crown band is inside out"); },
      drawImage(src) {
        const op = this.globalCompositeOperation, from = src.owner;
        if (op === "destination-in") { if (src.mask === "openings" || from?.mask === "openings") this.bare = false; return; }
        if (op === "destination-out") { if (from?.mask === "crown") { this.onCrown = false; if (name === "fx") seen.goldCut++; } return; }
        if (src.mask) { this.mask = src.mask; return; }
        if (name === "elec") {
          seen.shown++;
          if (from?.bare) found.add("lightning not cut to the openings");
          if (from?.onCrown) found.add("light on the crown");
          return;
        }
        if (from?.bare && !/blur\((?:[3-9]|\d\d)/.test(this.filter)) this.bare = true;
        this.onCrown = true;
      },
    };
    for (const m of ["setTransform", "beginPath", "moveTo", "lineTo", "arc", "ellipse", "closePath", "translate", "scale"]) g[m] = () => {};
    for (const m of ["createRadialGradient", "createLinearGradient", "createConicGradient"]) g[m] = () => ({ addColorStop() {} });
    g.canvas.owner = g;
    return g;
  };
  const el = context("elec"), fx = context("fx"), images = [];
  const sb = {
    Math, REDUCED: false, el, fx, hiveImg: { getBoundingClientRect: () => ({ left: 692, top: 245, width: 536, height: 494 }) },
    window: { devicePixelRatio: 1, innerWidth: 1920, innerHeight: 1080 }, canvas: {}, fxCanvas: {}, elecCanvas: {}, sizeFloorLayer() {},
    stage: { style: { setProperty() {} }, classList: { add() {} } },
    document: { createElement: () => { made++; const g = context("layer"); return { getContext: () => g }; } },
    Path2D: class { moveTo() {} lineTo() {} closePath() {} },
    Image: class { constructor() { images.push(this); this.complete = masksLoad; this.naturalWidth = masksLoad ? 998 : 0; } set src(v) { this.mask = /splash_hive_(\w+)\.png/.exec(v)[1]; } },
  };
  vm.createContext(sb);
  vm.runInContext(`
    const rand = (a, b) => a + Math.random() * (b - a);
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    ${between(JS, "const smooth = ", "const PULSE_PERIOD")}
    ${GEOMETRY}
    ${code}
    layout();
    if (crownWells) { crownWells.wells = frontAir.air = true; for (const d of tipDiscs) d.wells = true; }
    globalThis.api = { sparks, sparkHole, moveSparks, drawSparks, out, hive, drawLight, updateBursts, fireBurst, bursts, outerBolts, tipHop, CROWN_LANES, get live() { return flashLevel >= 0.02; }, get ready() { return lightReady; } };`, sb);
  if (use) return use(sb.api);
  const buffers = made;
  let live = 0, struck = 0;
  for (let f = 0; f < frames; f++) {
    if (f % 12 === 0) { // by turns a low hole, always with a cable snap, and a hole of each crown lane, always with a strike on the crown
      const turn = (f / 12) % 3, [, via, tips] = sb.api.CROWN_LANES[turn === 1 ? 0 : 1];
      sb.api.bursts.length = 0; sb.api.fireBurst([8, 9, 19][turn]);
      if (turn) sb.api.bursts[0].crown = { j: 0, via, tips }; else sb.api.bursts[0].cable ??= { j: 0, x: 0.49, y: 0.6 };
    }
    sb.api.updateBursts(1 / 60);
    for (const g of [el, fx]) { g.globalCompositeOperation = "source-over"; g.onCrown = g.bare = false; }
    sb.api.drawLight(f / 60, 0.5, 1 / 60);
    if (fx.onCrown) found.add("gold light on the crown");
    if (fx.bare) found.add("a crisp bolt added to the gold light, not cut to the openings");
    if (sb.api.live) live++;
    struck += sb.api.bursts[0]?.tips.length ? 1 : 0;
  }
  return { found: [...found], shown: seen.shown, live, struck, ready: sb.api.ready, grew: made - buffers, masks: images.map((i) => i.mask) };
}
/** The drawing code with one piece changed; the piece must really be there. */
const broken = (from, to = "") => { assert.ok(DRAWING.includes(from), `splash.js still has: ${from}`); return DRAWING.replace(from, to); };

describe("every electric drawing goes through the masks", () => {
  test("strike frames: cut to the openings, crown taken out, one finished picture, no new buffers", () => {
    const r = flaws(DRAWING);
    assert.deepEqual(r.found, []);
    assert.deepEqual(r.masks, ["openings", "crown", "edges"]);
    assert.ok(r.live > 30 && r.shown >= r.live, `${r.live} live frames, ${r.shown} pictures`);
    assert.ok(r.struck > 5, `${r.struck} frames with a bolt on the crown`);
    assert.equal(r.grew, 0, "buffers are made once and reused");
  });

  test("without the masks no lightning is drawn at all", () => {
    const r = flaws(DRAWING, { masksLoad: false });
    assert.equal(r.ready, false);
    assert.equal(r.shown, 0);
    assert.ok(!r.found.some((f) => /elec-canvas|openings/.test(f)), r.found.join());
    assert.ok(r.live > 30, "the strikes themselves were running");
  });

  test("the only thing that touches the visible electric canvas is that one picture", () => {
    const code = JS.slice(0, JS.indexOf("// ==== Sound")).replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s\/\/ .*$/gm, "");
    const uses = [...code.matchAll(/(?<![\w.$-])el(?![\w-])[^\n;]{0,40}/g)].map((m) => m[0]);
    assert.equal(uses.length, 4, uses.join(" | "));
    assert.match(uses.join("\n"), /^el = elecCanvas\.getContext\("2d"\)\nel\.globalCompositeOperation = "source-over\nel\.drawImage\(out\.canvas, box\.x[^\n]*\nel, ctx\]\) \{ c\.setTransform/);
  });

  test("the blue shine inside the crown stays off its rubies", () => {
    const rubies = [...between(JS, "const CROWN_SPOTS = [", "];").matchAll(/\[([\d.]+), ([\d.]+), [^\]]*"ruby"[^\]]*\]/g)].map((m) => [m[1] * plate.w, m[2] * plate.h]);
    assert.ok(rubies.length >= 3, `${rubies.length} rubies`);
    for (const r of rubies) for (const poly of CROWN_WELLS) assert.ok(!inside(r, poly), `ruby ${r.map(Math.round)}`);
  });

  for (const [name, code, flaw] of [
    ["the cut to the openings is gone", () => broken("cutTo(ink, openCut);"), /openings/],
    ["the crown is not cut out", () => broken("cutAway(out, crownCut);"), /light on the crown/],
    ["sparks are painted after the crown was cut out", () => broken("cutAway(out, crownCut);", "cutAway(out, crownCut); drawSparks(); drawCableSnaps();"), /light on the crown/],
    ["a bolt is drawn straight onto the canvas", () => broken("drawBolt(ink, arc, AL)", "drawBolt(el, arc, AL)"), /straight onto/],
    ["a bolt is drawn on top of the slabs", () => broken("drawBolt(ink, arc, AL)", "drawBolt(out, arc, AL)"), /openings/],
    ["the glow through the honey is a crisp line", () => broken("rim.filter = `blur("+"${(9 * hive.s * dpr).toFixed(1)}px)`;"), /openings/],
    ["the bolts outside are not held off the crown band", () => broken("out.clip(frontAir, \"evenodd\");\n  out.lineJoin", "out.lineJoin"), /openings/],
    ["the clip around the crown band is inside out", () => broken("out.clip(frontAir, \"evenodd\");\n  out.lineJoin", "out.clip(frontAir);\n  out.lineJoin"), /inside out/],
    ["a bolt is drawn on the crown after it was cut out", () => broken("mirrorInCrown(); drawTipFlares(); }", "mirrorInCrown(); drawTipFlares(); drawFront(); }"), /light on the crown/],
    ["the cable snap is not held behind the hive", () => broken("out.clip(underHive);"), /openings/],
    ["the gold light lies on the crown", () => broken("if (lightReady) cutCrownFrom(fx);"), /gold light/],
  ]) test(`a bypass is noticed: ${name}`, () => assert.match(flaws(code()).found.join(), flaw));
});

describe("bolts outside the hive go around the crown, never across it", () => {
  const TIPS = CROWN_TIPS.map(([x, y]) => [x * plate.w, y * plate.h]);
  /** Plate pixels of crown metal under a bolt at its full width, farther than 9 px from the tips it may touch. */
  const onMetal = (arc, tips, hive) => {
    let n = 0;
    for (const [pts, half] of [[arc.main, 2.3], ...arc.branches.map((b) => [b, 1.3])]) for (let i = 1; i < pts.length; i++) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], l = Math.hypot(x1 - x0, y1 - y0) || 1;
      for (let d = 0; d <= l; d += 0.5) for (const o of [-half, 0, half]) {
        const x = (x0 + ((x1 - x0) * d - (y1 - y0) * o) / l - hive.x) / hive.s, y = (y0 + ((y1 - y0) * d + (x1 - x0) * o) / l - hive.y) / hive.s;
        if (y > 0 && crown.at(x, y) > 128 && tips.every((t) => Math.hypot(TIPS[t][0] - x, TIPS[t][1] - y) > 9)) n++;
      }
    }
    return n;
  };

  test("500 rolls of every lane hole and every hop: exact ends, no metal but the struck tips, never through the band", () => flaws(DRAWING, { use: (api) => {
    let hits = 0, rolls = 0;
    const plateXY = ([x, y]) => [(x - api.hive.x) / api.hive.s, (y - api.hive.y) / api.hive.s];
    const check = (arc, tips) => {
      rolls++; hits += onMetal(arc, tips, api.hive) ? 1 : 0;
      for (const p of [arc.main, ...arc.branches].flat()) assert.ok(!inside(plateXY(p), CROWN_BAND), "off the band");
      assert.ok(Math.hypot(...plateXY(arc.main.at(-1)).map((v, i) => v - TIPS[tips.at(-1)][i])) < 0.5, "lands exactly on its tip");
    };
    for (const [holes, via, tips] of CROWN_LANES) {
      for (const h of holes) for (let k = 0; k < 500; k++) {
        const b = { front: [], holes: [h], at: [0], t: 0, wave: [{ end: 1 }, { end: 1 }, { end: 2 }], flips: 0, crown: { j: 0, via, tips } };
        api.outerBolts(b);
        assert.equal(b.outer.length, 1); assert.deepEqual([...b.tips], [tips[0]], "the outermost tip first");
        check(b.outer[0], [tips[0]]);
      }
      for (const k of [0, 1]) for (let n = 0; n < 500; n++) check(api.tipHop(tips[k], tips[k + 1]), [tips[k], tips[k + 1]]);
    }
    assert.equal(rolls, 5 * 500 + 4 * 500);
    assert.ok(hits <= rolls / 500, `${hits} of ${rolls} bolts touch metal`); // they would only pass behind it
  } }));
});

describe("sparks are embers spat out of the openings, never pins stuck on a slab", () => {
  const STEP = 1 / 60;
  /** Every ember of `rounds` strikes on every hole, with the hole that threw it. */
  const thrown = (api, rounds = 30) => HOLES.flatMap((_, h) => Array.from({ length: rounds }, () => { api.sparks.length = 0; api.sparkHole(h); return { h, list: api.sparks.slice() }; }));

  test("born at an opening: in the hole itself, or at the outer end of the gap beside it", () => flaws(DRAWING, { use: (api) => {
    for (const { h, list } of thrown(api)) for (const s of list) {
      const x = (s.x - api.hive.x) / api.hive.s, y = (s.y - api.hive.y) / api.hive.s, [hx, hy, face] = HOLES[h];
      const inHole = Math.hypot(x - hx * plate.w, y - hy * plate.h) < 9;
      const gap = SEAM_HEX.findIndex(([l, o, , , , r], i) => i && Math.abs(y - o * plate.h) < 1 && Math.min(Math.abs(x - l * plate.w), Math.abs(x - r * plate.w)) < 1);
      assert.ok(inHole || (face === 0 && gap > 0), `hole ${h}: ember at ${x.toFixed(0)},${y.toFixed(0)}`);
      if (inHole) assert.ok(openings.at(x, y) > 100, `hole ${h}: that spot is open`);
      else assert.ok(Math.sign(s.vx) === (x < 500 ? -1 : 1), "from the end of a gap it flies away from the hive");
      if (face) assert.equal(Math.sign(s.vx), face, "a side hole throws outward");
    }
  } }));

  test("staggered: the embers of one hole leave one after the other, in different directions and at different speeds", () => flaws(DRAWING, { use: (api) => {
    for (const { list } of thrown(api)) {
      assert.ok(list.length >= 3 && list.length <= 5, `${list.length} embers`);
      list.forEach((s, i) => { if (i) assert.ok(s.wait - list[i - 1].wait >= 0.0139, "never two at once"); });
      assert.equal(new Set(list.map((s) => Math.hypot(s.vx, s.vy).toFixed(3))).size, list.length);
    }
    api.sparks.length = 0; api.sparkHole(13);
    const [x, y] = [api.sparks.at(-1).x, api.sparks.at(-1).y];
    api.moveSparks(STEP / 4);
    assert.deepEqual([api.sparks.at(-1).x, api.sparks.at(-1).y, api.sparks.at(-1).run], [x, y, 0], "one that waits does not move");
  } }));

  test("each one tapers to a point at both ends, is hairline thin, and its tail never reaches back behind the opening", () => flaws(DRAWING, { use: (api) => {
    let shapes = 0, path = [];
    Object.assign(api.out, { beginPath() { path = []; }, moveTo: (x, y) => path.push([x, y]), lineTo: (x, y) => path.push([x, y]), arc() { assert.fail("no round head"); }, stroke() { assert.fail("no even line"); } });
    for (let h = 0; h < HOLES.length; h++) {
      api.sparks.length = 0; api.sparkHole(h);
      const one = api.sparks.slice();
      for (let f = 0; f < 30; f++) {
        api.moveSparks(STEP);
        for (const s of api.sparks.splice(0)) {
          api.out.fill = () => {
            const [head, a, tail, b] = path, wide = Math.hypot(a[0] - b[0], a[1] - b[1]);
            assert.equal(path.length, 4); assert.ok(wide <= 7, `${wide.toFixed(1)} px with its glow`);
            assert.ok(Math.hypot(tail[0] - head[0], tail[1] - head[1]) <= s.run + 6, "no longer than its own way");
            shapes++;
          };
          api.sparks.push(s); api.drawSparks(); api.sparks.length = 0;
        }
        api.sparks.push(...one.filter((s) => s.life > 0));
      }
    }
    assert.ok(shapes > 500, `${shapes} shapes`);
  } }));
});
