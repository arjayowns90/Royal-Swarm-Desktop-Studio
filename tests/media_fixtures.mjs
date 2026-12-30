// v1.1.10 (M1): the smallest media files whose structure is whole, for the tests that need "a clip" or "a sound". No test in here.
// They are built from their parts, so a test can also cut one off or leave a part out.
import zlib from "node:zlib";
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
export const box = (type, body = Buffer.alloc(0)) => Buffer.concat([u32(8 + body.length), Buffer.from(type, "latin1"), body]);
export const mp4Bytes = (media = 200) => Buffer.concat([box("ftyp", Buffer.from("isom\0\0\x02\0isomiso2", "latin1")), box("moov", box("mvhd", Buffer.alloc(100))), box("mdat", Buffer.alloc(media, 7))]);
export function wavBytes(sound = 80) {
  const h = Buffer.alloc(44); h.write("RIFF", 0); h.writeUInt32LE(36 + sound, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16_000, 24); h.writeUInt32LE(32_000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(sound, 40); return Buffer.concat([h, Buffer.alloc(sound)]);
}
const segment = (mark, body) => Buffer.concat([Buffer.from([0xff, mark, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
/** The marks of a JPEG, the frame header with its size, and a scan with data. */
export const jpegBytes = ({ width = 1, height = 1, scan = 32 } = {}) => Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1")),
  segment(0xc0, Buffer.from([8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0])), segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.alloc(scan, 5), Buffer.from([0xff, 0xd9])]);
export const pngChunk = (type, body) => { const b = Buffer.concat([Buffer.from(type, "latin1"), body]); return Buffer.concat([u32(body.length), b, u32(zlib.crc32(b))]); };
/**
 * v1.1.11 (M1b): a PNG whose picture data really has the size its header names. passes: the size of each Adam7 pass, for an interlaced one.
 * raw changes the unpacked rows, pack the packed ones, parts = into how many IDAT chunks they are cut.
 */
export function pngBytes({ width = 1, height = 1, depth = 1, color = 0, passes = null, raw = (b) => b, pack = (b) => b, parts = 1 } = {}) {
  const bits = depth * { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  const rows = Buffer.alloc((passes || [[width, height]]).reduce((n, [w, h]) => n + h * (1 + Math.ceil((w * bits) / 8)), 0));
  const data = pack(zlib.deflateSync(raw(rows))); const step = Math.ceil(data.length / parts);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", Buffer.concat([u32(width), u32(height), Buffer.from([depth, color, 0, 0, passes ? 1 : 0])])),
    ...(color === 3 ? [pngChunk("PLTE", Buffer.alloc(6, 9))] : []), ...Array.from({ length: parts }, (_, i) => pngChunk("IDAT", data.subarray(i * step, (i + 1) * step))), pngChunk("IEND", Buffer.alloc(0))]);
}
