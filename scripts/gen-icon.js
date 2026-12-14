// Generates a 1024x1024 app icon PNG (pure Node, no image deps).
// Design: amber rounded-square background + white hexagon ring + sun/mountain glyph.
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const OUT = 1024;
const SS = 2; // supersampling factor
const W = OUT * SS;
const H = OUT * SS;

// ---------- PNG writing ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, "ascii");
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePNG(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

// ---------- SDF helpers ----------
function sdRoundBox(px, py, hx, hy, r) {
  const dx = Math.abs(px) - (hx - r);
  const dy = Math.abs(py) - (hy - r);
  const ax = Math.max(dx, 0), ay = Math.max(dy, 0);
  return Math.min(Math.max(dx, dy), 0) + Math.hypot(ax, ay) - r;
}
// Regular hexagon (flat-top), circumradius R: intersection of 3 slab pairs.
function sdHex(px, py, R) {
  const a = R * Math.cos(Math.PI / 6); // inradius
  let d = -1e9;
  for (let k = 0; k < 3; k++) {
    const ang = (k * Math.PI) / 3; // 0, 60, 120 degrees
    const nx = Math.cos(ang), ny = Math.sin(ang);
    d = Math.max(d, Math.abs(px * nx + py * ny) - a);
  }
  return d;
}
function sdCircle(px, py, r) {
  return Math.hypot(px, py) - r;
}
// Triangle SDF approximation via 3 half-planes (inward normals).
function sdTri(px, py, v0, v1, v2) {
  let d = -1e9;
  const verts = [v0, v1, v2];
  for (let i = 0; i < 3; i++) {
    const a = verts[i], b = verts[(i + 1) % 3];
    let nx = -(b[1] - a[1]), ny = b[0] - a[0];
    const len = Math.hypot(nx, ny);
    nx /= len; ny /= len;
    // ensure normal points inward (toward centroid)
    const cx = (v0[0] + v1[0] + v2[0]) / 3 - a[0];
    const cy = (v0[1] + v1[1] + v2[1]) / 3 - a[1];
    if (nx * cx + ny * cy < 0) { nx = -nx; ny = -ny; }
    d = Math.max(d, (px - a[0]) * nx + (py - a[1]) * ny);
  }
  return d;
}
const cov = (d) => Math.min(Math.max(0.5 - d, 0), 1); // 1px AA

// ---------- Render at SS resolution ----------
const cx = W / 2, cy = H / 2;
const buf = Buffer.alloc(W * H * 4);

const top = [255, 199, 61];    // amber
const bottom = [233, 122, 15]; // deep honey
const white = [255, 255, 255];

for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const px = x + 0.5 - cx, py = y + 0.5 - cy;
    let r = 0, g = 0, b = 0, a = 0;

    // background rounded square
    const dBg = sdRoundBox(px, py, 440 * SS, 440 * SS, 190 * SS);
    const bgA = cov(dBg);
    if (bgA > 0) {
      const t = (py / (440 * SS) + 1) / 2; // 0 top -> 1 bottom
      const br = top[0] + (bottom[0] - top[0]) * t;
      const bg2 = top[1] + (bottom[1] - top[1]) * t;
      const bb = top[2] + (bottom[2] - top[2]) * t;
      r = br; g = bg2; b = bb; a = bgA;
    }

    // glyph: hexagon ring
    const dHex = sdHex(px, py, 268 * SS);
    const ring = cov(Math.abs(dHex) - 24 * SS);
    // glyph: sun
    const dSun = sdCircle(px + 92 * SS, py + 88 * SS, 44 * SS);
    const sun = cov(dSun);
    // glyph: two mountains
    const dM1 = sdTri(px, py, [-150 * SS, 150 * SS], [-10 * SS, -30 * SS], [128 * SS, 150 * SS]);
    const dM2 = sdTri(px, py, [30 * SS, 150 * SS], [128 * SS, 42 * SS], [226 * SS, 150 * SS]);
    const mtn = Math.max(cov(dM1), cov(dM2));
    // clip sun/mountains inside the hexagon ring; ring always visible
    const inner = cov(-(dHex + 4 * SS));
    const glyphA = Math.min(1, Math.max(ring, inner * Math.max(sun, mtn)));

    if (glyphA > 0) {
      r = r + (white[0] - r) * glyphA;
      g = g + (white[1] - g) * glyphA;
      b = b + (white[2] - b) * glyphA;
      a = Math.max(a, glyphA);
    }

    const o = (y * W + x) * 4;
    buf[o] = Math.round(r);
    buf[o + 1] = Math.round(g);
    buf[o + 2] = Math.round(b);
    buf[o + 3] = Math.round(a * 255);
  }
}

// ---------- Downsample SS -> OUT (box filter) ----------
const final = Buffer.alloc(OUT * OUT * 4);
for (let y = 0; y < OUT; y++) {
  for (let x = 0; x < OUT; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const o = ((y * SS + sy) * W + (x * SS + sx)) * 4;
        r += buf[o]; g += buf[o + 1]; b += buf[o + 2]; a += buf[o + 3];
      }
    }
    const n = SS * SS;
    const o = (y * OUT + x) * 4;
    final[o] = Math.round(r / n);
    final[o + 1] = Math.round(g / n);
    final[o + 2] = Math.round(b / n);
    final[o + 3] = Math.round(a / n);
  }
}

mkdirSync(dirname(OUT === 0 ? "" : "scripts/app-icon.png"), { recursive: true });
writeFileSync("scripts/app-icon.png", encodePNG(OUT, OUT, final));
console.log("Wrote scripts/app-icon.png (1024x1024)");