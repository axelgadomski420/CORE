/**
 * Generate the PWA PNG icons from the RADAR glyph (Stage 7).
 *
 * Dependency-free by design: a minimal PNG encoder (zlib deflate + CRC32)
 * and a tiny rasterizer that draws the same geometry as public/icon.svg —
 * obsidian rounded square, two violet radar rings, the sweep line and the
 * signal-green centre dot. Output is deterministic; re-run after changing
 * the glyph: `node scripts/generate-icons.mjs`.
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

// ---------- PNG encoder ----------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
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

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- Rasterizer (geometry mirrors public/icon.svg, viewBox 64) ----------
const BG = [10, 10, 14, 255];
const VIOLET = [196, 181, 253, 255];
const GREEN = [74, 222, 128, 255];
const TRANSPARENT = [0, 0, 0, 0];

function render(size, { maskable = false } = {}) {
  const px = new Uint8Array(size * size * 4);
  const scale = size / 64;
  // Maskable icons: full-bleed background (no transparent corners) and the
  // glyph shrunk into the ~80% safe zone.
  const glyphScale = maskable ? 0.78 : 1;
  const toPx = (v) => (maskable ? 32 + (v - 32) * glyphScale : v) * scale;
  const set = (x, y, color) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    px[i] = color[0];
    px[i + 1] = color[1];
    px[i + 2] = color[2];
    px[i + 3] = color[3];
  };
  // Background: rounded rect radius 14 (or full bleed when maskable).
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const gx = x / scale;
      const gy = y / scale;
      let inside = true;
      if (!maskable) {
        const r = 14;
        const dx = Math.max(r - gx, 0, gx - (64 - r));
        const dy = Math.max(r - gy, 0, gy - (64 - r));
        inside = dx * dx + dy * dy <= r * r || (gx >= r && gx <= 64 - r) || (gy >= r && gy <= 64 - r);
        inside = (gx >= 0 && gx <= 64 && gy >= 0 && gy <= 64) && (dx * dx + dy * dy <= r * r + 0.001 || (gx > r && gx < 64 - r) || (gy > r && gy < 64 - r));
      }
      set(x, y, inside ? BG : TRANSPARENT);
    }
  }
  const ring = (radius, width) => {
    const steps = Math.ceil(2 * Math.PI * radius * scale) * 2;
    for (let s = 0; s < steps; s += 1) {
      const a = (s / steps) * Math.PI * 2;
      for (let w = -width / 2; w <= width / 2; w += 0.5) {
        const x = Math.round(toPx(32 + (radius + w) * Math.cos(a)));
        const y = Math.round(toPx(32 + (radius + w) * Math.sin(a)));
        set(x, y, VIOLET);
      }
    }
  };
  ring(22, 3);
  ring(11, 3);
  // Sweep line from centre to (47,17).
  const x0 = toPx(32);
  const y0 = toPx(32);
  const x1 = toPx(47);
  const y1 = toPx(17);
  const lineSteps = Math.ceil(Math.hypot(x1 - x0, y1 - y0)) * 2;
  for (let s = 0; s <= lineSteps; s += 1) {
    const t = s / lineSteps;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        set(Math.round(x0 + (x1 - x0) * t) + dx, Math.round(y0 + (y1 - y0) * t) + dy, VIOLET);
      }
    }
  }
  // Centre dot.
  const dotR = 3.2 * scale * glyphScale;
  for (let y = Math.floor(y0 - dotR - 1); y <= y0 + dotR + 1; y += 1) {
    for (let x = Math.floor(x0 - dotR - 1); x <= x0 + dotR + 1; x += 1) {
      if (Math.hypot(x - x0, y - y0) <= dotR) set(x, y, GREEN);
    }
  }
  return encodePng(size, size, Buffer.from(px));
}

writeFileSync(join(outDir, 'icon-192.png'), render(192));
writeFileSync(join(outDir, 'icon-512.png'), render(512));
writeFileSync(join(outDir, 'icon-maskable-512.png'), render(512, { maskable: true }));
console.log('icons written: icon-192.png, icon-512.png, icon-maskable-512.png');
