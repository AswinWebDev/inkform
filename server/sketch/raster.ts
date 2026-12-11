/**
 * Minimal dependency-free rasterizer: draws normalized strokes into a PNG.
 * Used to build the exact images the vision model reads:
 *   - clean: just the ink, for recognising the subject and its distinctive marks
 *   - annotated: coordinate grid, axis labels and stroke ids, for tracing geometry
 */
import { deflateSync } from "node:zlib";
import type { Stroke } from "../../shared/plan.ts";

type RGB = [number, number, number];

class Canvas {
  data: Uint8Array;
  constructor(
    readonly w: number,
    readonly h: number,
    bg: RGB = [255, 255, 255],
  ) {
    this.data = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i++) this.data.set(bg, i * 3);
  }
  blend(x: number, y: number, c: RGB, a: number) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h || a <= 0) return;
    const i = (y * this.w + x) * 3;
    const d = this.data;
    d[i] = d[i]! + (c[0] - d[i]!) * a;
    d[i + 1] = d[i + 1]! + (c[1] - d[i + 1]!) * a;
    d[i + 2] = d[i + 2]! + (c[2] - d[i + 2]!) * a;
  }
  /** Anti-aliased thick polyline. Coverage is max-combined per call so joints don't darken. */
  polyline(pts: [number, number][], width: number, c: RGB, alpha = 1) {
    if (pts.length === 0) return;
    const r = width / 2;
    const cov = new Map<number, number>();
    const segs = pts.length === 1 ? [[pts[0]!, pts[0]!]] : pts.slice(1).map((p, i) => [pts[i]!, p]);
    for (const [a, b] of segs) {
      const minX = Math.floor(Math.min(a![0], b![0]) - r - 1);
      const maxX = Math.ceil(Math.max(a![0], b![0]) + r + 1);
      const minY = Math.floor(Math.min(a![1], b![1]) - r - 1);
      const maxY = Math.ceil(Math.max(a![1], b![1]) + r + 1);
      const dx = b![0] - a![0],
        dy = b![1] - a![1];
      const len2 = dx * dx + dy * dy || 1e-9;
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const px = x + 0.5,
            py = y + 0.5;
          const t = Math.max(0, Math.min(1, ((px - a![0]) * dx + (py - a![1]) * dy) / len2));
          const d = Math.hypot(a![0] + t * dx - px, a![1] + t * dy - py);
          const k = Math.max(0, Math.min(1, r + 0.5 - d));
          if (k <= 0) continue;
          const key = y * this.w + x;
          if ((cov.get(key) ?? 0) < k) cov.set(key, k);
        }
      }
    }
    for (const [key, k] of cov) this.blend(key % this.w, Math.floor(key / this.w), c, k * alpha);
  }
  rect(x0: number, y0: number, w: number, h: number, c: RGB, a = 1) {
    for (let y = Math.round(y0); y < Math.round(y0 + h); y++)
      for (let x = Math.round(x0); x < Math.round(x0 + w); x++) this.blend(x, y, c, a);
  }
  text(s: string, x: number, y: number, c: RGB, scale = 2) {
    let cx = Math.round(x);
    for (const ch of s) {
      const glyph = FONT[ch];
      if (glyph) {
        glyph.forEach((row, ry) => {
          for (let rx = 0; rx < 5; rx++) {
            if (row & (1 << (4 - rx))) this.rect(cx + rx * scale, Math.round(y) + ry * scale, scale, scale, c);
          }
        });
      }
      cx += 6 * scale;
    }
  }
  textWidth(s: string, scale = 2) {
    return s.length * 6 * scale - scale;
  }
  png(): Buffer {
    const raw = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let y = 0; y < this.h; y++) {
      raw[y * (this.w * 3 + 1)] = 0;
      raw.set(this.data.subarray(y * this.w * 3, (y + 1) * this.w * 3), y * (this.w * 3 + 1) + 1);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0);
    ihdr.writeUInt32BE(this.h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw, { level: 6 })),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

// 5x7 bitmap glyphs (rows top to bottom, 5 bits each)
const FONT: Record<string, number[]> = {
  "0": [14, 17, 19, 21, 25, 17, 14],
  "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 2, 4, 8, 31],
  "3": [30, 1, 1, 14, 1, 1, 30],
  "4": [2, 6, 10, 18, 31, 2, 2],
  "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [6, 8, 16, 30, 17, 17, 14],
  "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14],
  "9": [14, 17, 17, 15, 1, 2, 12],
  "-": [0, 0, 0, 31, 0, 0, 0],
  ".": [0, 0, 0, 0, 0, 12, 12],
  s: [0, 0, 15, 16, 14, 1, 30],
  x: [0, 0, 17, 10, 4, 10, 17],
  y: [0, 0, 17, 17, 15, 1, 14],
  " ": [0, 0, 0, 0, 0, 0, 0],
};

const STROKE_COLORS: RGB[] = [
  [214, 39, 40],
  [31, 119, 180],
  [44, 160, 44],
  [148, 103, 189],
  [255, 127, 14],
  [23, 190, 207],
  [140, 86, 75],
  [227, 119, 194],
  [188, 189, 34],
  [127, 127, 127],
];

export interface RasterOptions {
  size?: number;
  annotate?: boolean;
}

/** Renders normalized strokes (y up, longest side -1..1) into a square PNG. */
export function renderSketch(strokes: Stroke[], opts: RasterOptions = {}): Buffer {
  const size = opts.size ?? 768;
  const annotate = opts.annotate ?? false;
  const margin = annotate ? 64 : 32;
  const span = 1.12; // drawing occupies -1..1; leave a little room
  const inner = size - margin * 2;
  const toPx = (x: number, y: number): [number, number] => [
    margin + ((x + span) / (2 * span)) * inner,
    margin + ((span - y) / (2 * span)) * inner,
  ];
  const c = new Canvas(size, size);
  if (annotate) {
    for (let g = -1; g <= 1.0001; g += 0.25) {
      const major = Math.abs(g % 0.5) < 1e-6;
      const zero = Math.abs(g) < 1e-6;
      const col: RGB = zero ? [120, 150, 220] : major ? [175, 195, 235] : [215, 225, 245];
      const [x0, y0] = toPx(g, -span);
      const [, y1] = toPx(g, span);
      c.polyline([[x0, y0], [x0, y1]], zero ? 1.6 : 1, col);
      const [hx0, hy] = toPx(-span, g);
      const [hx1] = toPx(span, g);
      c.polyline([[hx0, hy], [hx1, hy]], zero ? 1.6 : 1, col);
      if (major) {
        const label = g === 0 ? "0" : g.toFixed(1).replace(/^(-?)0\./, "$1.");
        const [lx] = toPx(g, -span);
        c.text(label, lx - c.textWidth(label) / 2, size - margin + 12, [70, 90, 140]);
        const [, ly] = toPx(-span, g);
        c.text(label, margin - 12 - c.textWidth(label), ly - 7, [70, 90, 140]);
      }
    }
    c.text("x", size - margin + 14, size - margin + 12, [70, 90, 140]);
    c.text("y", margin - 26, margin - 30, [70, 90, 140]);
  }
  strokes.forEach((s, i) => {
    const pts = s.points.map(([x, y]) => toPx(x, y));
    const col: RGB = annotate ? STROKE_COLORS[i % STROKE_COLORS.length]! : [25, 25, 30];
    c.polyline(pts, annotate ? 3 : 4, col);
  });
  if (annotate) {
    // stroke id labels at each stroke's midpoint, on a white tag
    const placed: [number, number][] = [];
    strokes.forEach((s, i) => {
      if (s.points.length === 0) return;
      const mid = s.points[Math.floor(s.points.length / 2)]!;
      let [x, y] = toPx(mid[0], mid[1]);
      x += 8;
      y -= 20;
      for (let tries = 0; tries < 6 && placed.some(([px, py]) => Math.abs(px - x) < 34 && Math.abs(py - y) < 18); tries++) y -= 18;
      placed.push([x, y]);
      const label = s.id;
      const w = c.textWidth(label);
      c.rect(x - 3, y - 3, w + 6, 20, [255, 255, 255], 0.88);
      c.text(label, x, y, STROKE_COLORS[i % STROKE_COLORS.length]!);
    });
  }
  return c.png();
}
