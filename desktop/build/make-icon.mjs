// Draws Jarvis's icon (two squircle eyes on dark glass) as PNGs, no dependencies: node build/make-icon.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = b => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function png(w, h, rgba) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
// signed distance to a rounded rectangle centered at (cx, cy)
const rrect = (x, y, cx, cy, hw, hh, r) => { const qx = Math.abs(x - cx) - (hw - r), qy = Math.abs(y - cy) - (hh - r); return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r; };
function icon(S, square = false) { // square: no rounded corners (iOS rounds home-screen icons itself)
  const buf = Buffer.alloc(S * S * 4), k = S / 256;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const px = x + .5, py = y + .5;
    const bg = square ? 1 : Math.min(1, Math.max(0, .5 - rrect(px, py, S / 2, S / 2, S / 2, S / 2, 58 * k)));
    const d = Math.hypot(px - S / 2, py - S * .36) / S; // background: radial glow toward the top
    let r = 28 - d * 26, g = 32 - d * 28, b = 41 - d * 33, a = bg;
    for (const ex of [96, 160]) {
      const e = Math.min(1, Math.max(0, .5 - rrect(px, py, ex * k, 128 * k, 25 * k, 41 * k, 17 * k)));
      if (e > 0) { const t = (py - 87 * k) / (82 * k); const er = 238 - t * 37, eg = 246 - t * 35, eb = 255 - t * 28; r = r + (er - r) * e; g = g + (eg - g) * e; b = b + (eb - b) * e; }
      const glow = Math.max(0, 1 - Math.max(0, rrect(px, py, ex * k, 128 * k, 25 * k, 41 * k, 17 * k)) / (18 * k)) * .18;
      r += glow * 120; g += glow * 140; b += glow * 160;
    }
    const i = (y * S + x) * 4; buf[i] = Math.min(255, r); buf[i + 1] = Math.min(255, g); buf[i + 2] = Math.min(255, b); buf[i + 3] = Math.round(a * 255);
  }
  return png(S, S, buf);
}
mkdirSync(new URL('../assets/', import.meta.url), { recursive: true });
writeFileSync(new URL('../assets/icon.png', import.meta.url), icon(256));
writeFileSync(new URL('../assets/tray.png', import.meta.url), icon(32));
// the phone app served by the brain: iPhone home screen and the install manifest
writeFileSync(new URL('../../brain/public/icon-180.png', import.meta.url), icon(180, true));
writeFileSync(new URL('../../brain/public/icon-512.png', import.meta.url), icon(512, true));
console.log('icons written');
