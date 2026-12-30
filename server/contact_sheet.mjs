// v2.15.0: contact sheets. All pictures of a live test as one numbered grid. Whoever judges looks at the grid first and opens at
// most three pictures at full size, so a test with twenty pictures costs one picture and not twenty.
import crypto from "node:crypto";
import { safeSlice } from "./context_meter.mjs"; // v1.1.11 (M2b): a cut never leaves half an emoji
import { mediaProblem } from "./media_shape.mjs";

export const SHEET_MAX_PICTURES = 30;
/** Full-size pictures Queen Bee may open after she saw the grid. */
export const SHEET_MAX_DETAILS = 3;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const TYPES = [["png", Buffer.from([0x89, 0x50, 0x4e, 0x47])], ["jpeg", Buffer.from([0xff, 0xd8, 0xff])], ["webp", Buffer.from("RIFF")]];
/** "png", "jpeg", "webp" or null, from the bytes and never from the name. A picture that was cut off is null too (v1.1.10, M1). */
export function pictureType(buffer) {
  const hit = Buffer.isBuffer(buffer) && buffer.length > 16 ? TYPES.find(([, head]) => buffer.subarray(0, head.length).equals(head))?.[0] : null;
  return hit === "webp" && buffer.subarray(8, 12).toString("latin1") !== "WEBP" || mediaProblem(buffer, `image/${hit}`) ? null : hit || null;
}
/** The grid fills its window exactly, so picture n is always at the same share of the sheet, at any size. */
export const gridOf = (count) => { const cols = Math.max(1, Math.ceil(Math.sqrt(count))); return { cols, rows: Math.max(1, Math.ceil(count / cols)) }; };

/**
 * shots: [{ label, buffer }]. Numbers run from 1 to N in this order.
 * details(numbers) opens full-size pictures: at most SHEET_MAX_DETAILS different ones over the whole life of the sheet.
 */
export function createContactSheet(shots) {
  if (!Array.isArray(shots) || !shots.length) throw new Error("There are no pictures for a contact sheet");
  if (shots.length > SHEET_MAX_PICTURES) throw new Error(`A contact sheet holds at most ${SHEET_MAX_PICTURES} pictures`);
  const pictures = shots.map((s, i) => {
    const type = pictureType(s.buffer);
    if (!type) throw new Error(`Picture ${i + 1} is not a readable picture`);
    return { n: i + 1, label: safeSlice(s.label || `Picture ${i + 1}`, 0, 120), type, buffer: s.buffer, sha256: crypto.createHash("sha256").update(s.buffer).digest("hex") };
  });
  const grid = gridOf(pictures.length);
  const opened = new Set();
  return {
    grid, pictures,
    count: () => ({ total: pictures.length, opened: opened.size, left: SHEET_MAX_DETAILS - opened.size }),
    details(numbers) {
      const want = [...new Set((Array.isArray(numbers) ? numbers : []).filter((n) => Number.isInteger(n) && n >= 1 && n <= pictures.length))];
      const given = want.filter((n) => { if (opened.has(n)) return true; if (opened.size >= SHEET_MAX_DETAILS) return false; opened.add(n); return true; });
      return { pictures: given.map((n) => pictures[n - 1]), refused: want.filter((n) => !given.includes(n)), ...this.count() };
    },
    /** The sheet as a page of its own. srcOf(picture) = where its image comes from. */
    html: (srcOf = (p) => `data:image/${p.type};base64,${p.buffer.toString("base64")}`) => `<!doctype html><meta charset="utf-8"><title>Contact sheet</title><style>html,body{margin:0;height:100%;overflow:hidden;background:#111;color:#fff;font:600 13px system-ui,sans-serif}main{display:grid;width:100vw;height:100vh;grid-template-columns:repeat(${grid.cols},1fr);grid-template-rows:repeat(${grid.rows},1fr)}figure{position:relative;margin:0;min-width:0;min-height:0;box-sizing:border-box;border:2px solid #111;background:#222;overflow:hidden}img{width:100%;height:100%;object-fit:contain;display:block}figcaption{position:absolute;left:0;top:0;padding:2px 8px;background:#000;font-size:18px}</style><main>${pictures.map((p) => `<figure data-n="${p.n}"><img alt="${esc(p.label)}" src="${esc(srcOf(p))}"><figcaption>${p.n}</figcaption></figure>`).join("")}</main>`,
    /** The same list in words, for the prompt. */
    index: () => pictures.map((p) => `${p.n}. ${p.label}`).join("\n"),
  };
}

export const DETAILS_ASK = `Look at the contact sheet first. Then choose the pictures you need at full size to judge this, at most ${SHEET_MAX_DETAILS}. Choose none when the grid is enough. End with exactly one block:\n\n\`\`\`qa-details\n[3, 7]\n\`\`\``;
/** The numbers in an answer. null = no readable choice. */
export function parseDetails(text) {
  const m = [...String(text ?? "").matchAll(/```qa-details[^\n]*\n([\s\S]*?)```/g)].at(-1);
  try { const v = JSON.parse(m?.[1]); return Array.isArray(v) ? v.filter(Number.isInteger) : null; } catch { return null; }
}
