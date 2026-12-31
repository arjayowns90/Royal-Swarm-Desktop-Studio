// v1.1.10 (M1): is a media file complete enough to be opened? sniffMedia() only knows the first bytes, so the first 24 bytes of a picture
// passed as a picture. This looks at the structure, without decoding: PNG, JPEG, WAV and MP4 / MOV / M4A. Every other type passes.
// It is lenient on purpose. Fine are: a PNG with a palette, a JPEG without its end mark, a WAV whose length was not known while it was
// written, an MP4 whose first box is not "ftyp". Not fine is a file that was cut off or holds no picture, sound or index.
// No imports from other server modules, so everybody can use it.
import fs from "node:fs";
import zlib from "node:zlib";

const WINDOW = 64 * 1024;
const MAX_PARTS = 1_000_000; // a file made of nothing but tiny parts never blocks the server
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ascii = (b, at = 0, n = b.length) => b.toString("latin1", at, at + n);

/** { size, at(pos, n) } of a Buffer or an open file. at() returns fewer bytes only at the end. */
function sourceOf(input) {
  if (Buffer.isBuffer(input)) return { size: input.length, at: (pos, n) => input.subarray(pos, pos + n) };
  const size = fs.fstatSync(input).size; let from = 0; let held = Buffer.alloc(0);
  return {
    size,
    at(pos, n) {
      if (pos < from || pos + n > from + held.length) {
        const b = Buffer.alloc(Math.max(n, WINDOW)); let got = 0;
        while (got < b.length) { const r = fs.readSync(input, b, got, b.length - got, pos + got); if (!r) break; got += r; }
        from = pos; held = b.subarray(0, got);
      }
      return held.subarray(pos - from, pos - from + n);
    },
  };
}

// ---- v1.1.11 (M1b): the pixels of a PNG are unpacked once, inside fixed limits, because a file can be whole and its picture still garbage
const PNG_DEPTHS = Object.freeze({ 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] });
const PNG_CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });
const MAX_IDAT = 40 * 1024 * 1024; const MAX_PIXELS = 128 * 1024 * 1024; // an 8K picture with transparency still fits
const PREFIX = 64 * 1024; // all that is looked at above these limits; unpacked it can never get larger than about 66 MB
const DEFLATE_MAX = 1040; // no zlib stream grows more than about 1032 times
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]; // x, y, step x, step y
/** The rows of the unpacked data as [bytes per row with its filter byte, number of rows], one entry per pass. */
function pngRows(d) {
  const w = d.readUInt32BE(0); const h = d.readUInt32BE(4); const bits = d[8] * PNG_CHANNELS[d[9]];
  const passes = d[12] ? ADAM7.map(([x, y, sx, sy]) => [Math.ceil((w - x) / sx), Math.ceil((h - y) / sy)]) : [[w, h]];
  return passes.filter(([pw, ph]) => pw > 0 && ph > 0).map(([pw, ph]) => [1 + Math.ceil((pw * bits) / 8), ph]);
}
function pngPixels(head, parts, total) {
  const damaged = "its picture data is damaged";
  const rows = pngRows(head); const expected = rows.reduce((sum, [bytes, n]) => sum + bytes * n, 0);
  if (expected > total * DEFLATE_MAX) return damaged;
  const whole = total <= MAX_IDAT && expected <= MAX_PIXELS;
  let out;
  try {
    out = whole ? zlib.inflateSync(Buffer.concat(parts), { maxOutputLength: expected + 1 })
      : zlib.inflateSync(Buffer.concat(parts, Math.min(total, PREFIX)), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  } catch { return damaged; } // also when it holds more than its own size allows
  if (whole ? out.length !== expected : !out.length) return damaged;
  let at = 0;
  for (const [bytes, n] of rows) for (let i = 0; i < n && at < out.length; i++, at += bytes) if (out[at] > 4) return damaged; // each row starts with its filter, 0 to 4
  return null;
}

/** IHDR first, whole chunks, picture data that unpacks to the size IHDR promises, and IEND. */
function png(s) {
  if (!s.at(0, 8).equals(PNG_HEAD)) return "it is damaged";
  let data = 0; let head = null; const parts = [];
  for (let pos = 8, first = true, n = 0; ; first = false, n++) {
    if (n > MAX_PARTS) return "it is damaged";
    const h = s.at(pos, 12); if (h.length < 12) return "it ends too early";
    const len = h.readUInt32BE(0); const type = ascii(h, 4, 4); const next = pos + 12 + len;
    if (!/^[A-Za-z]{4}$/.test(type)) return "it is damaged";
    if (next > s.size) return "it ends too early";
    if (first) {
      const d = s.at(pos + 8, 13);
      if (type !== "IHDR" || len !== 13 || !d.readUInt32BE(0) || !d.readUInt32BE(4) || !PNG_DEPTHS[d[9]]?.includes(d[8]) || d[10] || d[11] || d[12] > 1) return "it is damaged";
      head = Buffer.from(d);
    }
    if (type === "IDAT") {
      if (!data && len >= 2) { const z = s.at(pos + 8, 2); if ((z[0] & 15) !== 8 || z.readUInt16BE(0) % 31) return "its picture data is damaged"; }
      if (data < PREFIX || data + len <= MAX_IDAT) parts.push(s.at(pos + 8, data + len <= MAX_IDAT ? len : Math.min(len, PREFIX))); // never more in memory than the limit
      data += len;
    }
    if (type === "IEND") return data ? pngPixels(head, parts, data) : "it holds no picture data";
    pos = next;
  }
}

/** A frame header with a size, then a scan with data. What libjpeg skips between two segments is skipped here too. */
function jpeg(s) {
  let frame = false;
  for (let pos = 2, n = 0; ; n++) {
    if (n > MAX_PARTS) return "it is damaged";
    const h = s.at(pos, 4); if (h.length < 4) return "it ends too early";
    if (h[0] !== 0xff || h[1] === 0xff || h[1] === 0) { pos++; continue; }
    const m = h[1];
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { pos += 2; continue; }
    if (m === 0xd9) return "it holds no picture data";
    const len = h.readUInt16BE(2); if (len < 2) return "it is damaged";
    if (pos + 2 + len > s.size) return "it ends too early";
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
      const f = s.at(pos + 4, 6); if (len < 11 || f.length < 6 || !f.readUInt16BE(3) || !f[5]) return "it is damaged"; // a height of 0 is legal
      frame = true;
    }
    if (m === 0xda) {
      if (!frame) return "it is damaged";
      const scan = s.at(pos + 2 + len, 2);
      return !scan.length || (scan[0] === 0xff && (scan.length < 2 || scan[1] === 0xd9)) ? "it holds no picture data" : null;
    }
    pos += 2 + len;
  }
}

/** "fmt " with a usable format, then "data" with sound. A length of 0 or near 2 or 4 GB means: it was not known while writing. */
function wav(s) {
  let format = false;
  for (let pos = 12, n = 0; ; n++) {
    if (n > MAX_PARTS) return "it is damaged";
    const h = s.at(pos, 8); if (h.length < 8) return format ? "it holds no sound" : "it ends too early";
    const type = ascii(h, 0, 4); const len = h.readUInt32LE(4); const left = s.size - pos - 8;
    if (type === "data") {
      if (!format) return "it is damaged";
      if (!left) return "it holds no sound";
      return len > left && len < 0x7fff0000 ? "it ends too early" : null;
    }
    if (len > left) return "it ends too early";
    if (type === "fmt ") {
      const f = s.at(pos + 8, 16); if (len < 16 || !f.readUInt16LE(0) || !f.readUInt16LE(2) || !f.readUInt32LE(4)) return "it is damaged";
      format = true;
    }
    pos += 8 + len + (len & 1);
  }
}

/** Whole boxes up to the end, among them the index ("moov") and an "mdat" with content (a "moof" only describes one). Bytes that are no box count only after index and media. */
function mp4(s) {
  let index = false; let media = false;
  for (let pos = 0, n = 0; pos < s.size; n++) {
    if (n > MAX_PARTS) return "it is damaged";
    const h = s.at(pos, 16); const done = index && media;
    if (h.length < 8) return done ? null : "it ends too early";
    const type = ascii(h, 4, 4); let size = h.readUInt32BE(0); let head = 8;
    if (!/^[\x20-\x7e\xa9]{4}$/.test(type)) return done ? null : "it is damaged";
    if (size === 1) { if (h.length < 16) return "it ends too early"; size = Number(h.readBigUInt64BE(8)); head = 16; }
    else if (size === 0) size = s.size - pos; // up to the end of the file
    if (size < head) return done ? null : "it is damaged";
    if (pos + size > s.size) return "it ends too early";
    if (type === "moov") { if (size <= head) return "it is damaged"; index = true; }
    if (type === "mdat" && size > head) media = true;
    pos += size;
  }
  return !index ? "it has no index, so nothing can play it" : media ? null : "it holds no picture or sound";
}

/** v1.2.1 (M1, M3): the box at `pos` as { type, at, head, end }, or null when it is none or does not lie whole before `limit`. */
function boxAt(s, pos, limit) {
  const h = s.at(pos, 16); if (h.length < 8 || pos + 8 > limit) return null;
  const type = ascii(h, 4, 4); let size = h.readUInt32BE(0); let head = 8;
  if (!/^[\x20-\x7e\xa9]{4}$/.test(type)) return null;
  if (size === 1) { if (h.length < 16) return null; size = Number(h.readBigUInt64BE(8)); head = 16; }
  else if (size === 0) size = limit - pos;
  return size < head || pos + size > limit ? null : { type, at: pos, head, end: pos + size };
}
const MAX_PADS = 1000; const MAX_BOXES = 10_000;
/** The first box of an open file that is no padding, however long the padding is. */
export function firstBoxOf(fd) {
  const s = sourceOf(fd);
  for (let pos = 0, n = 0; n <= MAX_PADS; n++) {
    const b = boxAt(s, pos, s.size); if (!b || !/^(?:free|skip|wide)$/.test(b.type)) return b;
    pos = b.end;
  }
  return null;
}
/** v1.2.1 (M3): an old QuickTime film has no "ftyp". It is one when it holds media data and a video track that says what its pictures are. */
export function isPlainQuickTime(fd) {
  const s = sourceOf(fd); let left = MAX_BOXES; const broken = Symbol("broken");
  /** The boxes in a part of the file. Throws on the first one that is none, and when there are too many. */
  function* boxes(from, to) { for (let pos = from; pos < to;) { const b = boxAt(s, pos, to); if (!b || --left < 0) throw broken; yield b; pos = b.end; } }
  const inside = (b) => boxes(b.at + b.head, b.end);
  const find = (b, type) => { for (const x of inside(b)) if (x.type === type) return x; return null; };
  function isVideo(trak) {
    const mdia = find(trak, "mdia"); const hdlr = mdia && find(mdia, "hdlr"); if (!hdlr || hdlr.end - hdlr.at - hdlr.head < 12 || ascii(s.at(hdlr.at + hdlr.head + 8, 4)) !== "vide") return false;
    const minf = find(mdia, "minf"); const stbl = minf && find(minf, "stbl"); const stsd = stbl && find(stbl, "stsd"); if (!stsd || stsd.end - stsd.at - stsd.head < 16) return false;
    const count = s.at(stsd.at + stsd.head + 4, 4).readUInt32BE(0); if (count < 1 || count > 64) return false;
    let pos = stsd.at + stsd.head + 8;
    for (let i = 0; i < count; i++) {
      const e = boxAt(s, pos, stsd.end); if (!e || /^(?:free|skip|wide)$/.test(e.type) || e.end - e.at < 86) return false;
      pos = e.end;
    }
    return pos === stsd.end;
  }
  try {
    let video = false; let media = false;
    for (const b of boxes(0, s.size)) {
      if (b.type === "ftyp") return false;
      if (b.type === "mdat" && b.end - b.at > b.head) media = true;
      if (b.type === "moov") for (const t of inside(b)) if (t.type === "trak" && isVideo(t)) video = true;
    }
    return video && media;
  } catch (e) { if (e === broken) return false; throw e; }
}

const CHECKS = Object.freeze({ "image/png": png, "image/jpeg": jpeg, "audio/wav": wav, "video/mp4": mp4, "video/quicktime": mp4, "audio/mp4": mp4 });

/**
 * What is wrong with a media file, in a few words, or null. `input`: a Buffer with the whole file, or a path. `mime`: what the first
 * bytes said (sniffMedia). A type without a check here is null as well.
 */
export function mediaProblem(input, mime) {
  const check = Object.hasOwn(CHECKS, String(mime)) ? CHECKS[mime] : null; if (!check) return null;
  if (Buffer.isBuffer(input)) return check(sourceOf(input));
  const fd = fs.openSync(input, "r");
  try { return check(sourceOf(fd)); } finally { fs.closeSync(fd); }
}
