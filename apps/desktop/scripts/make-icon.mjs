// Draws the app icon and writes build/icon.png (512 px) and build/icon.ico
// (16-256 px, PNG entries, what electron-builder and Windows 10/11 use).
// No dependencies: shapes are rasterized here with 4x4 supersampling.
//
//   node scripts/make-icon.mjs
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

const out = path.resolve(import.meta.dirname, '../build');

// Colors: a blue rounded square, white "< ✓ >".
const TOP = [77, 156, 248];
const BOTTOM = [31, 111, 235];
const WHITE = [255, 255, 255];

/** Distance from p to the segment a-b. */
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Inside a rounded square of side 1 (unit coordinates), corner radius r. */
function inRoundedSquare(x, y, inset, r) {
  const lo = inset;
  const hi = 1 - inset;
  if (x < lo || x > hi || y < lo || y > hi) return false;
  const cx = Math.min(Math.max(x, lo + r), hi - r);
  const cy = Math.min(Math.max(y, lo + r), hi - r);
  return Math.hypot(x - cx, y - cy) <= r;
}

// Strokes in unit coordinates: [ax, ay, bx, by].
const STROKES = [
  // <
  [0.3, 0.33, 0.17, 0.5],
  [0.17, 0.5, 0.3, 0.67],
  // >
  [0.7, 0.33, 0.83, 0.5],
  [0.83, 0.5, 0.7, 0.67],
  // check mark
  [0.36, 0.52, 0.45, 0.61],
  [0.45, 0.61, 0.61, 0.4],
];

function render(size) {
  const px = new Uint8Array(size * size * 4);
  const ss = 4;
  // Small icons get relatively thicker strokes and less inset so they stay readable.
  const width = size <= 24 ? 0.095 : size <= 48 ? 0.08 : 0.07;
  const inset = size <= 32 ? 0.02 : 0.04;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let cover = 0;
      let white = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (x + (sx + 0.5) / ss) / size;
          const v = (y + (sy + 0.5) / ss) / size;
          if (!inRoundedSquare(u, v, inset, 0.2)) continue;
          cover++;
          if (STROKES.some((s) => segDist(u, v, s[0], s[1], s[2], s[3]) <= width / 2)) white++;
        }
      }
      const n = ss * ss;
      const i = (y * size + x) * 4;
      if (!cover) continue;
      const t = y / (size - 1);
      const bg = TOP.map((c, k) => c + (BOTTOM[k] - c) * t);
      const w = white / cover;
      for (let k = 0; k < 3; k++) px[i + k] = Math.round(bg[k] * (1 - w) + WHITE[k] * w);
      px[i + 3] = Math.round((cover / n) * 255);
    }
  }
  return png(size, px);
}

// ---------- PNG and ICO encoding ----------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // no filter
    Buffer.from(rgba.buffer, y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function ico(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // icon
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + 16 * images.length;
  for (const { size, data } of images) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size; // 0 means 256
    e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4); // planes
    e.writeUInt16LE(32, 6); // bits per pixel
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

await mkdir(out, { recursive: true });
const sizes = [16, 24, 32, 48, 64, 128, 256];
await writeFile(path.join(out, 'icon.ico'), ico(sizes.map((size) => ({ size, data: render(size) }))));
await writeFile(path.join(out, 'icon.png'), render(512));
console.log(`Wrote ${path.join(out, 'icon.ico')} and icon.png`);
