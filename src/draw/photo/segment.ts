/**
 * Picks one item out of a photo, inside a box the person dragged around it, and returns
 * its outline (plus the outlines of differently coloured regions inside it, like a car's
 * windows) as polylines in image pixels. Pure TypeScript on RGBA pixels, no libraries:
 *
 * 1. colour models: background = the ring around the box and the box's own border,
 *    item = the middle of the box (small k-means in Lab);
 * 2. every pixel in the box goes to the nearer model; a few rounds refine both models;
 * 3. smoothing, the piece under the box centre, holes filled;
 * 4. the outline is traced (Moore neighbours), simplified and lightly smoothed.
 */
export type Pt = [number, number];
export interface Img {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel */
  data: Uint8ClampedArray;
}
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Segment {
  /** closed outline of the item, image pixels */
  outline: Pt[];
  /**
   * The same silhouette split into its thick core and thin attachments (a mug's body and
   * its handle), so each becomes its own stroke and part; absent when nothing sticks out.
   */
  pieces?: Pt[][];
  /** holes you can see the background through (the inside of a mug's handle) */
  holes: Pt[][];
  /** closed outlines of regions inside it that differ in colour (windows, a label, a face) */
  inner: Pt[][];
  /** share of the box the item covers (0..1) */
  coverage: number;
  /** the item's filled mask on the work grid, for measuring widths (a figure's limbs) */
  mask?: ItemMask;
}

/** A coarse mask: cell (gx, gy) covers image pixels from x0 + gx*sx, y0 + gy*sy. */
export interface ItemMask {
  w: number;
  h: number;
  data: Uint8Array;
  x0: number;
  y0: number;
  sx: number;
  sy: number;
}

const WORK = 220;

// ------------------------------------------------------------------ colour

function lab(r: number, g: number, b: number): [number, number, number] {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const [R, G, B] = [lin(r), lin(g), lin(b)];
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047);
  const y = f(R * 0.2126 + G * 0.7152 + B * 0.0722);
  const z = f((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
  // lightness at half weight, so shading and highlights count less than real colour changes
  return [(116 * y - 16) * 0.5, 500 * (x - y), 200 * (y - z)];
}

type C3 = [number, number, number];
const d2 = (a: C3, b: C3) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/**
 * Small k-means. Seeds are picked farthest-first (deterministic), so a minority colour
 * (a white stripe on a red mug) gets a cluster of its own instead of being averaged away.
 */
function kmeans(samples: C3[], k: number, iters = 6): C3[] {
  if (!samples.length) return [];
  const kk = Math.min(k, samples.length);
  const step = Math.max(1, Math.floor(samples.length / 1500));
  const pool = samples.filter((_, i) => i % step === 0);
  let centers: C3[] = [[...pool[Math.floor(pool.length / 2)]!] as C3];
  const dmin = pool.map((p) => d2(p, centers[0]!));
  while (centers.length < kk) {
    let far = 0;
    for (let i = 1; i < pool.length; i++) if (dmin[i]! > dmin[far]!) far = i;
    if (dmin[far]! < 1) break;
    const c = [...pool[far]!] as C3;
    centers.push(c);
    pool.forEach((p, i) => (dmin[i] = Math.min(dmin[i]!, d2(p, c))));
  }
  for (let it = 0; it < iters; it++) {
    const sum = centers.map((): [number, number, number, number] => [0, 0, 0, 0]);
    for (const s of samples) {
      let best = 0;
      let bd = Infinity;
      for (let c = 0; c < centers.length; c++) {
        const d = d2(s, centers[c]!);
        if (d < bd) (bd = d), (best = c);
      }
      const acc = sum[best]!;
      acc[0] += s[0];
      acc[1] += s[1];
      acc[2] += s[2];
      acc[3] += 1;
    }
    centers = centers.map((c, i) => {
      const [a, b, d, n] = sum[i]!;
      return n ? ([a / n, b / n, d / n] as C3) : c;
    });
  }
  return centers;
}

const nearest = (p: C3, centers: C3[]) => {
  let bd = Infinity;
  for (const c of centers) bd = Math.min(bd, d2(p, c));
  return bd;
};

// ------------------------------------------------------------------ masks

/** 3x3 majority filter. */
function majority(m: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(m.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let n = 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h) n += m[yy * w + xx]!;
        }
      out[y * w + x] = n >= 5 ? 1 : 0;
    }
  return out;
}

/** Connected components (4-neighbour) of value 1; returns labels and sizes. */
function components(m: Uint8Array, w: number, h: number): { label: Int32Array; sizes: number[] } {
  const label = new Int32Array(m.length).fill(-1);
  const sizes: number[] = [];
  const stack: number[] = [];
  for (let i = 0; i < m.length; i++) {
    if (!m[i] || label[i] !== -1) continue;
    const id = sizes.length;
    let n = 0;
    label[i] = id;
    stack.push(i);
    while (stack.length) {
      const j = stack.pop()!;
      n++;
      const x = j % w;
      const y = (j - x) / w;
      const nb = [x > 0 ? j - 1 : -1, x < w - 1 ? j + 1 : -1, y > 0 ? j - w : -1, y < h - 1 ? j + w : -1];
      for (const q of nb) if (q >= 0 && m[q] && label[q] === -1) (label[q] = id), stack.push(q);
    }
    sizes.push(n);
  }
  return { label, sizes };
}

/**
 * Joins nearby pieces (a mug's top and body split by a white stripe): a gap pixel is
 * filled when two different pieces both lie within `r` pixels of it, so the bridge never
 * spreads into a hole of one piece (the inside of a handle). Keeps the biggest result.
 */
function joinPieces(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const { label, sizes } = components(m, w, h);
  const reach = new Uint8Array(m.length);
  const seen = new Int32Array(m.length).fill(-1);
  for (let id = 0; id < sizes.length; id++) {
    // breadth-first distance from this piece, up to r
    let frontier: number[] = [];
    for (let i = 0; i < m.length; i++) if (label[i] === id) frontier.push(i), (seen[i] = id);
    for (let d = 0; d < r && frontier.length; d++) {
      const next: number[] = [];
      for (const j of frontier) {
        const x = j % w;
        for (const q of [x > 0 ? j - 1 : -1, x < w - 1 ? j + 1 : -1, j - w, j + w]) {
          if (q < 0 || q >= m.length || seen[q] === id) continue;
          seen[q] = id;
          if (!m[q]) reach[q] = Math.min(reach[q]! + 1, 2);
          next.push(q);
        }
      }
      frontier = next;
    }
  }
  const out = new Uint8Array(m.length);
  for (let i = 0; i < m.length; i++) out[i] = m[i] || reach[i]! >= 2 ? 1 : 0;
  const cc = components(out, w, h);
  const big = cc.sizes.indexOf(Math.max(...cc.sizes));
  for (let i = 0; i < out.length; i++) out[i] = cc.label[i] === big ? 1 : 0;
  return out;
}

/** One step of growing the 1s (v = 1) or the 0s (v = 0) into their 4 neighbours. */
function morphStep(src: Uint8Array, w: number, h: number, v: 0 | 1): Uint8Array {
  const out = new Uint8Array(src);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (src[i] === v) continue;
      if ((x > 0 && src[i - 1] === v) || (x < w - 1 && src[i + 1] === v) || (y > 0 && src[i - w] === v) || (y < h - 1 && src[i + w] === v)) out[i] = v;
    }
  return out;
}

/** Morphological closing: grow by r, then shrink by r (fills cracks narrower than 2r). */
function closeMask(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  let c = m;
  for (let k = 0; k < r; k++) c = morphStep(c, w, h, 1);
  for (let k = 0; k < r; k++) c = morphStep(c, w, h, 0);
  return c;
}

/** Morphological opening: shrink by r, then grow by r (removes parts thinner than 2r). */
function openMask(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  let c = m;
  for (let k = 0; k < r; k++) c = morphStep(c, w, h, 0);
  for (let k = 0; k < r; k++) c = morphStep(c, w, h, 1);
  return c;
}

/**
 * Splits a silhouette into its thick core and the thin parts attached to it (a handle, a
 * spout, legs): what an opening removes, when big enough, is an attachment. Corners the
 * opening rounds off are too small to count, so the core keeps its own outline.
 */
function splitPieces(m: Uint8Array, w: number, h: number, r: number, area: number): Uint8Array[] | null {
  const opened = openMask(m, w, h, r);
  const residue = new Uint8Array(m.length);
  for (let i = 0; i < m.length; i++) residue[i] = m[i] && !opened[i] ? 1 : 0;
  const rc = components(residue, w, h);
  const parts: Uint8Array[] = [];
  const taken = new Uint8Array(m.length);
  rc.sizes.forEach((sz, id) => {
    if (sz < area * 0.04 || parts.length >= 6) return;
    const p = new Uint8Array(m.length);
    for (let i = 0; i < p.length; i++) if (rc.label[i] === id) (p[i] = 1), (taken[i] = 1);
    parts.push(p);
  });
  if (!parts.length) return null;
  let core = new Uint8Array(m.length);
  for (let i = 0; i < core.length; i++) core[i] = m[i] && !taken[i] ? 1 : 0;
  const cc = components(core, w, h);
  if (!cc.sizes.length) return null;
  const big = cc.sizes.indexOf(Math.max(...cc.sizes));
  if (cc.sizes[big]! < area * 0.4) return null;
  for (let i = 0; i < core.length; i++) core[i] = cc.label[i] === big ? 1 : 0;
  core = fillHoles(core, w, h) as Uint8Array<ArrayBuffer>;
  return [core, ...parts.map((p) => fillHoles(p, w, h))];
}

/** Fills holes: everything not reachable from the border through 0s becomes 1. */
function fillHoles(m: Uint8Array, w: number, h: number): Uint8Array {
  const outside = new Uint8Array(m.length);
  const stack: number[] = [];
  const push = (i: number) => {
    if (!m[i] && !outside[i]) (outside[i] = 1), stack.push(i);
  };
  for (let x = 0; x < w; x++) push(x), push((h - 1) * w + x);
  for (let y = 0; y < h; y++) push(y * w), push(y * w + w - 1);
  while (stack.length) {
    const j = stack.pop()!;
    const x = j % w;
    const y = (j - x) / w;
    if (x > 0) push(j - 1);
    if (x < w - 1) push(j + 1);
    if (y > 0) push(j - w);
    if (y < h - 1) push(j + w);
  }
  const out = new Uint8Array(m.length);
  for (let i = 0; i < m.length; i++) out[i] = outside[i] ? 0 : 1;
  return out;
}

/** Outer boundary of the 1-region containing `start` (Moore-neighbour tracing). */
function trace(m: Uint8Array, w: number, h: number, start: number): Pt[] {
  const at = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && m[y * w + x] === 1;
  // walk left from the start to the region's edge
  let sx = start % w;
  const sy = (start - sx) / w;
  while (at(sx - 1, sy)) sx--;
  const dirs: Pt[] = [
    [-1, 0],
    [-1, -1],
    [0, -1],
    [1, -1],
    [1, 0],
    [1, 1],
    [0, 1],
    [-1, 1],
  ];
  const out: Pt[] = [[sx, sy]];
  let cx = sx;
  let cy = sy;
  let back = 0; // we came from the left (outside)
  for (let guard = 0; guard < w * h * 4; guard++) {
    let found = false;
    for (let k = 1; k <= 8; k++) {
      const d = (back + k) % 8;
      const nx = cx + dirs[d]![0];
      const ny = cy + dirs[d]![1];
      if (at(nx, ny)) {
        back = (d + 4) % 8;
        cx = nx;
        cy = ny;
        found = true;
        break;
      }
    }
    if (!found) break;
    if (cx === sx && cy === sy) break;
    out.push([cx, cy]);
  }
  return out;
}

/** Ramer-Douglas-Peucker on a closed polyline. */
export function simplifyClosed(pts: Pt[], eps: number): Pt[] {
  if (pts.length < 4) return pts;
  // split at the two farthest-apart points so the loop has real ends
  let far = 0;
  let fd = -1;
  for (let i = 0; i < pts.length; i++) {
    const d = (pts[i]![0] - pts[0]![0]) ** 2 + (pts[i]![1] - pts[0]![1]) ** 2;
    if (d > fd) (fd = d), (far = i);
  }
  const a = rdp(pts.slice(0, far + 1), eps);
  const b = rdp([...pts.slice(far), pts[0]!], eps);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}

function rdp(pts: Pt[], eps: number): Pt[] {
  if (pts.length < 3) return pts;
  const [a, b] = [pts[0]!, pts[pts.length - 1]!];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-9;
  let idx = 0;
  let md = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i]!;
    const d = Math.abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / len;
    if (d > md) (md = d), (idx = i);
  }
  if (md <= eps) return [a, b];
  return [...rdp(pts.slice(0, idx + 1), eps).slice(0, -1), ...rdp(pts.slice(idx), eps)];
}

/** One round of Chaikin corner cutting (closed), softening pixel steps. */
export function chaikin(pts: Pt[]): Pt[] {
  if (pts.length < 3) return pts;
  const out: Pt[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
  }
  return out;
}

function contourOf(mask: Uint8Array, w: number, h: number, start: number, toImg: (p: Pt) => Pt): Pt[] {
  const raw = trace(mask, w, h, start);
  if (raw.length < 6) return [];
  // pixel centres, simplified, then softened
  const simple = simplifyClosed(raw, 0.9);
  return chaikin(simple).map(toImg);
}

/**
 * A real inner part (a window, a stripe, a label) changes colour sharply at its edge; a
 * highlight or a shadow fades. Compares colours just inside and two pixels outside the
 * region's edge with the difference between the region and its surroundings.
 */
function crispEdge(region: Uint8Array, col: C3[], w: number, h: number, contrast: number): boolean {
  let sum = 0;
  let n = 0;
  for (let y = 2; y < h - 2; y++)
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x;
      if (!region[i]) continue;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        if (region[i + dx + dy * w]) continue;
        const o = i + 2 * dx + 2 * dy * w;
        sum += Math.sqrt(d2(col[i]!, col[o]!));
        n++;
      }
    }
  return n > 0 && sum / n >= contrast * 0.45;
}

// ------------------------------------------------------------------ main

export function segmentItem(
  img: Img,
  box: Rect,
  opts: { inner?: boolean; debug?: (d: { w: number; h: number; raw: Uint8Array; item?: Uint8Array }) => void } = {},
): Segment | null {
  const bx = Math.max(0, Math.floor(box.x));
  const by = Math.max(0, Math.floor(box.y));
  const bw = Math.min(img.width - bx, Math.ceil(box.w));
  const bh = Math.min(img.height - by, Math.ceil(box.h));
  if (bw < 8 || bh < 8) return null;
  // region = box + a margin ring for background samples
  const margin = Math.round(Math.max(bw, bh) * 0.08) + 2;
  const rx = Math.max(0, bx - margin);
  const ry = Math.max(0, by - margin);
  const rw = Math.min(img.width, bx + bw + margin) - rx;
  const rh = Math.min(img.height, by + bh + margin) - ry;
  const k = Math.min(1, WORK / Math.max(rw, rh));
  const w = Math.max(8, Math.round(rw * k));
  const h = Math.max(8, Math.round(rh * k));
  const sx = rw / w;
  const sy = rh / h;
  // box inside the work grid
  const b0x = Math.round((bx - rx) / sx);
  const b0y = Math.round((by - ry) / sy);
  const b1x = Math.min(w - 1, Math.round((bx + bw - rx) / sx) - 1);
  const b1y = Math.min(h - 1, Math.round((by + bh - ry) / sy) - 1);
  const inBox = (x: number, y: number) => x >= b0x && x <= b1x && y >= b0y && y <= b1y;

  // sample (box-averaged) Lab colours
  const col: C3[] = new Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      const x0 = Math.floor(rx + x * sx);
      const y0 = Math.floor(ry + y * sy);
      const x1 = Math.max(x0 + 1, Math.floor(rx + (x + 1) * sx));
      const y1 = Math.max(y0 + 1, Math.floor(ry + (y + 1) * sy));
      for (let yy = y0; yy < y1; yy += Math.max(1, Math.floor((y1 - y0) / 3)))
        for (let xx = x0; xx < x1; xx += Math.max(1, Math.floor((x1 - x0) / 3))) {
          const i = (Math.min(yy, img.height - 1) * img.width + Math.min(xx, img.width - 1)) * 4;
          r += img.data[i]!;
          g += img.data[i + 1]!;
          b += img.data[i + 2]!;
          n++;
        }
      col[y * w + x] = lab(r / n, g / n, b / n);
    }

  // initial samples
  const band = Math.max(1, Math.round(Math.min(b1x - b0x, b1y - b0y) * 0.03));
  let ring = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (!inBox(x, y)) ring++;
  // a tight box often touches the item: its border is background only when the photo has no room around it
  const useBand = ring < w * h * 0.08;
  const bgS: C3[] = [];
  const fgS: C3[] = [];
  const cx0 = b0x + (b1x - b0x) * 0.25;
  const cx1 = b0x + (b1x - b0x) * 0.75;
  const cy0 = b0y + (b1y - b0y) * 0.25;
  const cy1 = b0y + (b1y - b0y) * 0.75;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const c = col[y * w + x]!;
      if (!inBox(x, y) || (useBand && (x < b0x + band || x > b1x - band || y < b0y + band || y > b1y - band))) bgS.push(c);
      else if (x >= cx0 && x <= cx1 && y >= cy0 && y <= cy1) fgS.push(c);
    }
  let bg = kmeans(bgS, 5);
  // what is really around the item (the refined model below also learns mislabelled pixels)
  const around = bg;
  // the middle of the box can show background too (the hole of a ring): not the item's colour
  const fgClean = fgS.filter((c) => nearest(c, around) > 49);
  const fgAnchor = fgClean.length > Math.max(20, fgS.length * 0.1) ? fgClean : fgS;
  let fg = kmeans(fgAnchor, 5);
  let mask: Uint8Array = new Uint8Array(w * h);
  // a mild pull toward "item" in the middle of the box, none at its edge
  const cxm = (b0x + b1x) / 2;
  const cym = (b0y + b1y) / 2;
  const pull = (x: number, y: number) => {
    const c = 1 - Math.max(Math.abs(x - cxm) / Math.max((b1x - b0x) / 2, 1), Math.abs(y - cym) / Math.max((b1y - b0y) / 2, 1));
    const f = 1 + 0.6 * Math.max(0, c);
    return f * f;
  };
  for (let round = 0; round < 3; round++) {
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        mask[i] = inBox(x, y) && nearest(col[i]!, fg) < nearest(col[i]!, bg) * pull(x, y) ? 1 : 0;
      }
    // refine both models from the labelling, always keeping the first samples (the middle of
    // the box for the item, the ring for the background) so a colour once mislabelled (a white
    // stripe) can still come back
    const f: C3[] = fgAnchor.filter((_, j) => j % 2 === 0);
    const b: C3[] = bgS.filter((_, j) => j % 2 === 0);
    for (let i = 0; i < mask.length; i += 2) (mask[i] ? f : b).push(col[i]!);
    if (f.length < 10) break;
    fg = kmeans(f, 6, 4);
    bg = kmeans(b, 6, 4);
  }
  mask = majority(majority(mask, w, h), w, h);
  opts.debug?.({ w, h, raw: mask });

  // the item: the piece under the box centre (else the biggest) and every other sizeable
  // piece in the box (a mug's top and its handle split off by a stripe), joined across
  // small gaps, holes filled
  const { label, sizes } = components(mask, w, h);
  if (!sizes.length) return null;
  const centre = Math.round((b0y + b1y) / 2) * w + Math.round((b0x + b1x) / 2);
  let pick = label[centre]!;
  if (pick < 0 || sizes[pick]! < Math.max(...sizes) * 0.25) pick = sizes.indexOf(Math.max(...sizes));
  const boxArea = (b1x - b0x + 1) * (b1y - b0y + 1);
  if (sizes[pick]! < boxArea * 0.02) return null;
  const keep = new Set(sizes.map((sz, id) => (id === pick || sz >= Math.max(sizes[pick]! * 0.12, boxArea * 0.02) ? id : -1)).filter((id) => id >= 0));
  let item: Uint8Array = new Uint8Array(w * h);
  for (let i = 0; i < item.length; i++) item[i] = keep.has(label[i]!) ? 1 : 0;
  // seal hairline cracks (a shadow line under a stripe) so holes stay holes
  item = closeMask(item, w, h, Math.max(2, Math.round(Math.min(b1x - b0x, b1y - b0y) * 0.05)));
  if (keep.size > 1) item = joinPieces(item, w, h, Math.max(2, Math.round(Math.min(b1x - b0x, b1y - b0y) * 0.12)));
  const solid = item;
  item = fillHoles(item, w, h);
  // holes you can see the background through (inside a handle, between a chair's legs)
  const holeMask = new Uint8Array(w * h);
  for (let i = 0; i < item.length; i++) holeMask[i] = item[i] && !solid[i] ? 1 : 0;
  opts.debug?.({ w, h, raw: mask, item });

  const toImg = ([x, y]: Pt): Pt => [Math.round((rx + (x + 0.5) * sx) * 10) / 10, Math.round((ry + (y + 0.5) * sy) * 10) / 10];
  const first = item.indexOf(1);
  const outline = contourOf(item, w, h, first, toImg);
  if (outline.length < 3) return null;
  let area = 0;
  for (const v of item) area += v;

  // holes, then regions inside the item that differ in colour (windows, a face, a label)
  const holes: Pt[][] = [];
  const inner: Pt[][] = [];
  const seeThrough = new Uint8Array(w * h);
  {
    const hc = components(majority(holeMask, w, h), w, h);
    hc.sizes.forEach((sz, id) => {
      if (sz < area * 0.02 || holes.length >= 6) return;
      const comp = new Uint8Array(w * h);
      let likeBg = 0;
      for (let i = 0; i < comp.length; i++) {
        comp[i] = hc.label[i] === id ? 1 : 0;
        // a see-through hole shows the background itself; a highlight or a dark spot does not
        if (comp[i] && nearest(col[i]!, around) < 49) likeBg++;
      }
      if (likeBg < sz * 0.8) return;
      const pts = contourOf(comp, w, h, comp.indexOf(1), toImg);
      if (pts.length >= 3) holes.push(pts);
      for (let i = 0; i < comp.length; i++) if (comp[i]) seeThrough[i] = 1;
    });
  }
  // body and attachments (the item without its see-through holes, so a handle is a thin ring)
  let pieces: Pt[][] | undefined;
  {
    const body = new Uint8Array(w * h);
    for (let i = 0; i < body.length; i++) body[i] = item[i] && !seeThrough[i] ? 1 : 0;
    const split = splitPieces(body, w, h, Math.max(2, Math.round(Math.min(b1x - b0x, b1y - b0y) * 0.08)), area);
    if (split) {
      const loops = split.map((m) => contourOf(m, w, h, m.indexOf(1), toImg)).filter((l) => l.length >= 3);
      if (loops.length > 1) pieces = loops;
    }
  }
  if (opts.inner !== false) {
    const inside: number[] = [];
    // erode by two pixels so the outline's own edge isn't a region
    const er = new Uint8Array(item);
    for (let pass = 0; pass < 2; pass++) {
      const prev = new Uint8Array(er);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          if (!prev[i]) continue;
          if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !prev[i - 1] || !prev[i + 1] || !prev[i - w] || !prev[i + w]) er[i] = 0;
        }
    }
    for (let i = 0; i < er.length; i++) if (er[i]) inside.push(i);
    if (inside.length > 50) {
      const centers = kmeans(inside.filter((_, j) => j % 3 === 0).map((i) => col[i]!), 4, 6);
      const cls = new Int8Array(w * h).fill(-1);
      for (const i of inside) {
        let best = 0;
        let bd = Infinity;
        for (let c = 0; c < centers.length; c++) {
          const d = d2(col[i]!, centers[c]!);
          if (d < bd) (bd = d), (best = c);
        }
        cls[i] = best;
      }
      const counts = centers.map((_, c) => inside.filter((i) => cls[i] === c).length);
      const main = counts.indexOf(Math.max(...counts));
      const found: { size: number; pts: Pt[] }[] = [];
      for (let c = 0; c < centers.length; c++) {
        if (c === main || Math.sqrt(d2(centers[c]!, centers[main]!)) < 12) continue;
        let m: Uint8Array = new Uint8Array(w * h);
        for (const i of inside) if (cls[i] === c) m[i] = 1;
        m = majority(m, w, h);
        const cc = components(m, w, h);
        cc.sizes.forEach((sz, id) => {
          if (sz < area * 0.025) return;
          let comp: Uint8Array = new Uint8Array(w * h);
          for (let i = 0; i < comp.length; i++) comp[i] = cc.label[i] === id ? 1 : 0;
          comp = fillHoles(comp, w, h);
          const pts = contourOf(comp, w, h, comp.indexOf(1), toImg);
          if (pts.length >= 3 && crispEdge(comp, col, w, h, Math.sqrt(d2(centers[c]!, centers[main]!)))) found.push({ size: sz, pts });
        });
      }
      found.sort((a, b) => b.size - a.size);
      inner.push(...found.slice(0, 12).map((f) => f.pts));
    }
  }
  const itemMask: ItemMask = { w, h, data: item, x0: rx, y0: ry, sx, sy };
  return { outline, ...(pieces ? { pieces } : {}), holes, inner, coverage: Math.min(1, area / boxArea), mask: itemMask };
}

/** Maps a pad-space rectangle onto the image drawn at `place` (pad pixels). */
export function padToImage(r: Rect, place: Rect, img: { width: number; height: number }): Rect {
  const kx = img.width / place.w;
  const ky = img.height / place.h;
  const x0 = Math.max(0, (r.x - place.x) * kx);
  const y0 = Math.max(0, (r.y - place.y) * ky);
  const x1 = Math.min(img.width, (r.x + r.w - place.x) * kx);
  const y1 = Math.min(img.height, (r.y + r.h - place.y) * ky);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/** Where an image fits inside the pad (contain, with a margin), in pad pixels. */
export function fitImage(img: { width: number; height: number }, pad: [number, number], margin = 0.06): Rect {
  const k = Math.min((pad[0] * (1 - 2 * margin)) / img.width, (pad[1] * (1 - 2 * margin)) / img.height);
  const w = img.width * k;
  const h = img.height * k;
  return { x: (pad[0] - w) / 2, y: (pad[1] - h) / 2, w, h };
}
