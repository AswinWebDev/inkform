/**
 * Stroke clean-up: turns wobbly hand-drawn lines into the clean shapes the
 * person meant, before any geometry is built from them.
 *
 *  - near-straight strokes (and the straight sides of outlines) become straight,
 *    and lines within a few degrees of horizontal / vertical are levelled;
 *  - near-closed loops are closed and the pen's overshoot is trimmed;
 *  - near-circles and near-ellipses become perfect ones;
 *  - outlines made of straight sides become exact polygons (rectangles are squared up);
 *  - curves keep their shape but lose the hand jitter (Gaussian + Chaikin smoothing);
 *  - outlines that are nearly mirror-symmetric become exactly symmetric.
 *
 * Everything here is pure 2D math on drawing coordinates (y up), shared by the
 * server compiler and tests. The person's original strokes are never changed:
 * callers keep them for "Compare with drawing" and for the hand-drawn mode.
 */
import { chainStrokes, simplify, type Pt } from "./geometry.ts";

export type CleanKind = "line" | "circle" | "ellipse" | "rectangle" | "polygon" | "curve" | "raw";

export interface CleanResult {
  points: Pt[];
  closed: boolean;
  kind: CleanKind;
  /** the outline was made mirror-symmetric */
  symmetric?: "x" | "y" | null;
}

export interface CleanOptions {
  /** size of the whole part (drawing units); tolerances scale with it */
  size?: number;
  /** try to make closed outlines mirror-symmetric (flat parts, not long bodies) */
  symmetry?: boolean;
  /** treat the path as a closed outline even if its ends are apart */
  forceClosed?: boolean;
}

const DEG = Math.PI / 180;

// ------------------------------------------------------------------ small helpers

const sub = (a: Pt, b: Pt): Pt => [a[0] - b[0], a[1] - b[1]];
const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const r5 = (v: number) => Math.round(v * 1e5) / 1e5;
const roundPts = (pts: Pt[]): Pt[] => pts.map(([x, y]) => [r5(x), r5(y)] as Pt);

function finitePts(path: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of path) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    if (out.length && dist(out[out.length - 1]!, p) < 1e-7) continue;
    out.push([p[0], p[1]]);
  }
  return out;
}

export function pathLength(path: Pt[], closed = false): number {
  let l = 0;
  for (let i = 1; i < path.length; i++) l += dist(path[i]!, path[i - 1]!);
  if (closed && path.length > 2) l += dist(path[path.length - 1]!, path[0]!);
  return l;
}

export function bboxDiag(paths: Pt[][]): number {
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  for (const p of paths)
    for (const [x, y] of p) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
  return Number.isFinite(x0) ? Math.hypot(x1 - x0, y1 - y0) : 0;
}

/** Evenly spaced points along a path (step in drawing units). */
export function resampleUniform(path: Pt[], step: number, closed = false): Pt[] {
  const pts = closed && path.length > 2 ? [...path, path[0]!] : path;
  if (pts.length < 2 || step <= 0) return path.slice();
  const out: Pt[] = [pts[0]!];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!,
      b = pts[i]!;
    const seg = dist(a, b);
    let t = step - carry;
    while (t <= seg) {
      const k = t / seg;
      out.push([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]);
      t += step;
    }
    carry = seg - (t - step);
  }
  const last = pts[pts.length - 1]!;
  if (closed) {
    // drop a final sample that lands on the start
    if (out.length > 2 && dist(out[out.length - 1]!, out[0]!) < step * 0.5) out.pop();
  } else if (dist(out[out.length - 1]!, last) > step * 0.25) out.push([last[0], last[1]]);
  else out[out.length - 1] = [last[0], last[1]];
  return out;
}

/** Gaussian smoothing over the samples (sigma in samples); open paths keep their ends. */
export function gaussianSmooth(pts: Pt[], sigma: number, closed: boolean): Pt[] {
  const n = pts.length;
  if (n < 3 || sigma <= 0.3) return pts.slice();
  const rad = Math.max(1, Math.ceil(sigma * 2.5));
  const w = Array.from({ length: rad * 2 + 1 }, (_, k) => Math.exp(-((k - rad) ** 2) / (2 * sigma * sigma)));
  const out: Pt[] = [];
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) {
      out.push(pts[i]!);
      continue;
    }
    let sx = 0,
      sy = 0,
      sw = 0;
    // open paths: shrink the window near the ends so they don't get pulled inward
    const r = closed ? rad : Math.min(rad, i, n - 1 - i);
    for (let k = -r; k <= r; k++) {
      const j = closed ? (((i + k) % n) + n) % n : i + k;
      const wk = w[k + rad]!;
      sx += pts[j]![0] * wk;
      sy += pts[j]![1] * wk;
      sw += wk;
    }
    out.push([sx / sw, sy / sw]);
  }
  return out;
}

/** Chaikin corner cutting. Open paths keep their end points. */
export function chaikin(pts: Pt[], iterations: number, closed: boolean): Pt[] {
  let cur = pts.slice();
  for (let it = 0; it < iterations && cur.length >= 3; it++) {
    const out: Pt[] = [];
    const n = cur.length;
    if (!closed) out.push(cur[0]!);
    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const a = cur[i]!,
        b = cur[(i + 1) % n]!;
      out.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]], [0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
    }
    if (!closed) {
      out[1] = cur[0]!; // keep the end exactly and avoid a stub
      out.splice(1, 1);
      out[out.length - 1] = cur[n - 1]!;
    }
    cur = out;
  }
  return cur;
}

function turnAngle(a: Pt, b: Pt, c: Pt): number {
  const v1 = sub(b, a),
    v2 = sub(c, b);
  const l1 = Math.hypot(v1[0], v1[1]),
    l2 = Math.hypot(v2[0], v2[1]);
  if (l1 < 1e-9 || l2 < 1e-9) return 0;
  const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2);
  return Math.acos(Math.min(1, Math.max(-1, cos)));
}

/** Removes hairpin turns (pen doubling back on itself where strokes meet). */
function removeHairpins(pts: Pt[], closed: boolean): Pt[] {
  let cur = pts.slice();
  for (let pass = 0; pass < 8 && cur.length > 4; pass++) {
    const out: Pt[] = [];
    let removed = false;
    const n = cur.length;
    for (let i = 0; i < n; i++) {
      if (!closed && (i === 0 || i === n - 1)) {
        out.push(cur[i]!);
        continue;
      }
      const a = cur[(i - 1 + n) % n]!,
        b = cur[i]!,
        c = cur[(i + 1) % n]!;
      if (turnAngle(a, b, c) > 150 * DEG && out.length + (n - i) > 4) {
        removed = true;
        continue;
      }
      out.push(b);
    }
    cur = out;
    if (!removed) break;
  }
  return cur;
}

// ------------------------------------------------------------------ fits

export interface LineFit {
  c: Pt;
  /** unit direction */
  d: Pt;
  maxDev: number;
  rms: number;
}

/** Total-least-squares line through points. */
export function fitLine(pts: Pt[]): LineFit {
  const n = pts.length || 1;
  const cx = pts.reduce((s, p) => s + p[0], 0) / n;
  const cy = pts.reduce((s, p) => s + p[1], 0) / n;
  let sxx = 0,
    syy = 0,
    sxy = 0;
  for (const [x, y] of pts) {
    sxx += (x - cx) ** 2;
    syy += (y - cy) ** 2;
    sxy += (x - cx) * (y - cy);
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const d: Pt = [Math.cos(theta), Math.sin(theta)];
  let maxDev = 0,
    ss = 0;
  for (const [x, y] of pts) {
    const dev = Math.abs(-(x - cx) * d[1] + (y - cy) * d[0]);
    maxDev = Math.max(maxDev, dev);
    ss += dev * dev;
  }
  return { c: [cx, cy], d, maxDev, rms: Math.sqrt(ss / n) };
}

export interface EllipseFit {
  cx: number;
  cy: number;
  a: number;
  b: number;
  /** rotation of the a axis (radians) */
  theta: number;
  /** mean and max of |normalised radius - 1| */
  err: number;
  maxErr: number;
}

/** Ellipse through a closed outline: centroid + principal axes + least-squares radii. */
export function fitEllipse(pts: Pt[]): EllipseFit | null {
  const n = pts.length;
  if (n < 8) return null;
  const cx = pts.reduce((s, p) => s + p[0], 0) / n;
  const cy = pts.reduce((s, p) => s + p[1], 0) / n;
  let sxx = 0,
    syy = 0,
    sxy = 0;
  for (const [x, y] of pts) {
    sxx += (x - cx) ** 2;
    syy += (y - cy) ** 2;
    sxy += (x - cx) * (y - cy);
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const ct = Math.cos(theta),
    st = Math.sin(theta);
  // least squares for A = 1/a², B = 1/b² in u²A + v²B = 1
  let s40 = 0,
    s22 = 0,
    s04 = 0,
    s20 = 0,
    s02 = 0;
  const uv: Pt[] = pts.map(([x, y]) => [(x - cx) * ct + (y - cy) * st, -(x - cx) * st + (y - cy) * ct]);
  for (const [u, v] of uv) {
    s40 += u ** 4;
    s22 += u * u * v * v;
    s04 += v ** 4;
    s20 += u * u;
    s02 += v * v;
  }
  const det = s40 * s04 - s22 * s22;
  if (Math.abs(det) < 1e-18) return null;
  const A = (s20 * s04 - s22 * s02) / det;
  const B = (s40 * s02 - s22 * s20) / det;
  if (!(A > 0) || !(B > 0)) return null;
  const a = 1 / Math.sqrt(A),
    b = 1 / Math.sqrt(B);
  let err = 0,
    maxErr = 0;
  for (const [u, v] of uv) {
    const e = Math.abs(Math.sqrt((u * u) / (a * a) + (v * v) / (b * b)) - 1);
    err += e;
    maxErr = Math.max(maxErr, e);
  }
  return { cx, cy, a, b, theta, err: err / n, maxErr };
}

export function ellipsePoints(e: { cx: number; cy: number; a: number; b: number; theta: number }, count = 48): Pt[] {
  const ct = Math.cos(e.theta),
    st = Math.sin(e.theta);
  return Array.from({ length: count }, (_, k) => {
    const t = (2 * Math.PI * k) / count;
    const u = e.a * Math.cos(t),
      v = e.b * Math.sin(t);
    return [e.cx + u * ct - v * st, e.cy + u * st + v * ct] as Pt;
  });
}

// ------------------------------------------------------------------ loops

/**
 * Decides whether a path is a loop. A path whose end comes back near its start
 * is closed; the overshoot past the start (or a scribbled tail) is trimmed.
 */
export function closeNearLoop(path: Pt[], force = false): { points: Pt[]; closed: boolean } {
  const pts = finitePts(path);
  if (pts.length < 4) return { points: pts, closed: force && pts.length >= 3 };
  const L = pathLength(pts);
  const S = bboxDiag([pts]);
  const tol = Math.min(Math.max(0.07 * L, 0.04 * S), 0.22 * S);
  const start = pts[0]!;
  let best = pts.length - 1,
    bestD = Infinity;
  for (let i = Math.floor(pts.length * 0.6); i < pts.length; i++) {
    const d = dist(pts[i]!, start);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  // overshoot near the start too: the pen may start late and end late
  if (bestD <= tol) {
    let out = pts.slice(0, best + 1);
    if (out.length > 3 && dist(out[out.length - 1]!, out[0]!) < 1e-6) out = out.slice(0, -1);
    return { points: out, closed: out.length >= 3 };
  }
  return { points: pts, closed: force && pts.length >= 3 };
}

// ------------------------------------------------------------------ corners and runs

/** Indices of sharp corners on evenly spaced samples (window w samples). */
export function findCorners(pts: Pt[], closed: boolean, w: number): number[] {
  const n = pts.length;
  if (n < 2 * w + 3) return [];
  const at = (i: number) => (closed ? pts[((i % n) + n) % n]! : pts[Math.min(Math.max(i, 0), n - 1)]!);
  const turn1: number[] = new Array(n).fill(0);
  const isCand: boolean[] = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    if (!closed && (i < w || i > n - 1 - w)) continue;
    const t1 = turnAngle(at(i - w), at(i), at(i + w));
    const t2 = closed || (i >= 2 * w && i <= n - 1 - 2 * w) ? turnAngle(at(i - 2 * w), at(i), at(i + 2 * w)) : t1;
    turn1[i] = t1;
    // a corner turns within a short distance; a smooth arc keeps turning over a longer one
    isCand[i] = t1 > 38 * DEG && t1 > 0.56 * t2;
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!isCand[i]) continue;
    let isMax = true;
    for (let k = -w; k <= w && isMax; k++) {
      if (k === 0) continue;
      const j = closed ? (((i + k) % n) + n) % n : i + k;
      if (j < 0 || j >= n) continue;
      if (turn1[j]! > turn1[i]! || (turn1[j] === turn1[i] && j < i)) isMax = false;
    }
    if (isMax) out.push(i);
  }
  return out;
}

const STRAIGHT_REL = 0.055;

function isStraight(run: Pt[], S: number, minDim = Infinity): boolean {
  if (run.length < 2) return true;
  const len = dist(run[0]!, run[run.length - 1]!);
  if (len < 1e-6) return false;
  const pl = pathLength(run);
  if (pl > len * 1.08) return false;
  const f = fitLine(run);
  // a side of a thin shape must be straight relative to the shape's thickness too
  return f.maxDev <= Math.max(STRAIGHT_REL * len, 0.004 * S) && f.maxDev <= 0.06 * S && f.maxDev <= 0.1 * minDim;
}

/** Snap a direction to horizontal / vertical when it is within `deg` degrees. */
function snapDir(d: Pt, deg = 6): Pt {
  const ang = Math.atan2(d[1], d[0]);
  for (const k of [-2, -1, 0, 1, 2]) {
    const target = (k * Math.PI) / 2;
    if (Math.abs(ang - target) <= deg * DEG) return [Math.round(Math.cos(target)), Math.round(Math.sin(target))] as Pt;
  }
  return d;
}

function intersectLines(c1: Pt, d1: Pt, c2: Pt, d2: Pt): Pt | null {
  const den = d1[0] * d2[1] - d1[1] * d2[0];
  if (Math.abs(den) < Math.sin(12 * DEG)) return null;
  const t = ((c2[0] - c1[0]) * d2[1] - (c2[1] - c1[1]) * d2[0]) / den;
  return [c1[0] + d1[0] * t, c1[1] + d1[1] * t];
}

/** Smooths one curved run; open runs keep their end points (they meet corners). */
function smoothRun(run: Pt[], S: number, closed: boolean, step: number): Pt[] {
  if (run.length < 3) return run.slice();
  const sigma = Math.max((0.012 * S) / step, 1);
  let pts = gaussianSmooth(run, sigma, closed);
  pts = closed ? simplifyClosed(pts, 0.0025 * S) : simplify(pts, 0.0025 * S);
  pts = chaikin(pts, 3, closed);
  pts = closed ? simplifyClosed(pts, 0.0004 * S) : simplify(pts, 0.0004 * S);
  return pts;
}

function simplifyClosed(pts: Pt[], tol: number): Pt[] {
  if (pts.length < 5) return pts.slice();
  // split at the point farthest from the start so RDP sees two open halves
  let far = 0,
    fd = -1;
  for (let i = 0; i < pts.length; i++) {
    const d = dist(pts[i]!, pts[0]!);
    if (d > fd) {
      fd = d;
      far = i;
    }
  }
  const a = simplify(pts.slice(0, far + 1), tol);
  const b = simplify([...pts.slice(far), pts[0]!], tol);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}

// ------------------------------------------------------------------ open paths

/** Cleans an open stroke (a leg, a handle, a stem, one side of a tube). */
export function cleanOpen(path: Pt[], opts: CleanOptions = {}): CleanResult {
  const raw = finitePts(path);
  if (raw.length < 2) return { points: raw, closed: false, kind: "raw" };
  const own = bboxDiag([raw]);
  const S = Math.max(opts.size ?? own, own, 1e-4);
  if (own < 1e-4) return { points: raw, closed: false, kind: "raw" };
  const L = pathLength(raw);
  const step = Math.max(own / 160, L / 600, 1e-4);
  let pts = removeHairpins(resampleUniform(raw, step), false);
  if (pts.length < 2) return { points: roundPts(raw), closed: false, kind: "raw" };
  // the whole stroke is (nearly) straight: one exact line, levelled when close to H/V
  if (isStraight(pts, own)) return { points: roundPts(straightLine(pts)), closed: false, kind: "line" };
  // trim pen flicks: a short hook at either end
  const w = Math.max(2, Math.round((0.02 * own) / step));
  const hook = Math.max(0.08 * L, 3 * step);
  let cs = findCorners(pts, false, w);
  if (cs.length && cs[0]! * step < hook) {
    pts = pts.slice(cs[0]!);
    cs = findCorners(pts, false, w);
  }
  if (cs.length && (pts.length - 1 - cs[cs.length - 1]!) * step < hook) {
    pts = pts.slice(0, cs[cs.length - 1]! + 1);
    cs = findCorners(pts, false, w);
  }
  if (isStraight(pts, own)) return { points: roundPts(straightLine(pts)), closed: false, kind: "line" };
  const cuts = [0, ...cs, pts.length - 1];
  const out: Pt[] = [];
  let allStraight = true;
  for (let k = 0; k < cuts.length - 1; k++) {
    const run = pts.slice(cuts[k]!, cuts[k + 1]! + 1);
    let piece: Pt[];
    if (isStraight(run, own)) piece = [run[0]!, run[run.length - 1]!];
    else {
      allStraight = false;
      piece = smoothRun(run, own, false, step);
    }
    out.push(...(out.length ? piece.slice(1) : piece));
  }
  return { points: roundPts(out), closed: false, kind: allStraight ? "polygon" : "curve" };
}

/** The best straight line through the samples, from the first sample's foot to the last's. */
function straightLine(pts: Pt[]): Pt[] {
  const f = fitLine(pts);
  let d = f.d;
  // keep the drawing direction
  const a = pts[0]!,
    b = pts[pts.length - 1]!;
  if ((b[0] - a[0]) * d[0] + (b[1] - a[1]) * d[1] < 0) d = [-d[0], -d[1]];
  d = snapDir(d);
  const proj = (p: Pt) => (p[0] - f.c[0]) * d[0] + (p[1] - f.c[1]) * d[1];
  const t0 = proj(a),
    t1 = proj(b);
  return [
    [f.c[0] + d[0] * t0, f.c[1] + d[1] * t0],
    [f.c[0] + d[0] * t1, f.c[1] + d[1] * t1],
  ];
}

// ------------------------------------------------------------------ closed outlines

/** Cleans a closed outline (a slab, a wheel, a window, a crown). */
export function cleanClosed(path: Pt[], opts: CleanOptions = {}): CleanResult {
  const raw = finitePts(path);
  if (raw.length < 3) return { points: raw, closed: true, kind: "raw" };
  const own = bboxDiag([raw]);
  if (own < 1e-4) return { points: raw, closed: true, kind: "raw" };
  const L = pathLength(raw, true);
  const step = Math.max(own / 180, L / 700, 1e-4);
  let pts = removeHairpins(resampleUniform(raw, step, true), true);
  if (pts.length < 6) return { points: roundPts(raw), closed: true, kind: "raw" };
  // thin slabs (a table top seen edge-on) need a window shorter than their short side
  const xs = pts.map((p) => p[0]),
    ys = pts.map((p) => p[1]);
  const minDim = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const w = Math.max(2, Math.round(Math.min(0.022 * own, 0.22 * minDim) / step));
  const corners = findCorners(pts, true, w);

  // 1. a round loop: a perfect circle or ellipse (rounded boxes miss these limits)
  {
    const e = fitEllipse(pts);
    if (e && e.err < 0.03 && e.maxErr < 0.1 && Math.min(e.a, e.b) > 0.08 * Math.max(e.a, e.b)) {
      const round = Math.abs(e.a - e.b) / Math.max(e.a, e.b) < 0.07;
      let theta = e.theta;
      let { a, b } = e;
      if (round) {
        a = b = (e.a + e.b) / 2;
        theta = 0;
      } else {
        // level a nearly axis-aligned ellipse
        const k = Math.round(theta / (Math.PI / 2));
        if (Math.abs(theta - (k * Math.PI) / 2) < 7 * DEG) theta = (k * Math.PI) / 2;
      }
      const count = Math.min(Math.max(Math.round((2 * Math.PI * Math.max(a, b)) / (own * 0.02)), 40), 72);
      return { points: roundPts(ellipsePoints({ cx: e.cx, cy: e.cy, a, b, theta }, count)), closed: true, kind: round ? "circle" : "ellipse" };
    }
  }

  // 2. an exact rectangle, then any other polygon with straight sides
  let result: CleanResult | null = null;
  const rect = fitRectangle(pts, own, minDim);
  if (rect && shapeError(rect, pts, own, minDim)) result = { points: rect, closed: true, kind: "rectangle" };
  if (!result) {
    const poly = fitPolygon(pts, own, minDim);
    if (poly && shapeError(poly.points, pts, own, minDim)) result = { points: poly.points, closed: true, kind: poly.kind };
  }
  // 3. otherwise split into runs between corners: straight runs stay straight, curves are smoothed
  if (result) {
    /* polygon found */
  } else if (corners.length >= 2) {
    const n = pts.length;
    const runs: Pt[][] = [];
    for (let k = 0; k < corners.length; k++) {
      const a = corners[k]!,
        b = corners[(k + 1) % corners.length]!;
      const run: Pt[] = [];
      for (let i = a; ; i = (i + 1) % n) {
        run.push(pts[i]!);
        if (i === b) break;
      }
      runs.push(run);
    }
    const straight = runs.map((r) => isStraight(r, own, minDim));
    const out: Pt[] = [];
    runs.forEach((run, k) => {
      const piece = straight[k] ? [run[0]!, run[run.length - 1]!] : smoothRun(run, own, false, step);
      out.push(...piece.slice(0, -1));
    });
    result = { points: out, closed: true, kind: "curve" };
    if (!shapeError(out, pts, own, minDim)) result = null;
  }
  // a plain smooth outline when nothing else fits (or a fit strayed from the drawing)
  if (!result) result = { points: smoothRun(pts, own, true, step), closed: true, kind: "curve" };
  if (opts.symmetry !== false) {
    const sym = symmetrize(result.points, result.kind === "polygon" || result.kind === "rectangle");
    if (sym) result = { ...result, points: sym.points, symmetric: sym.axis };
  }
  return { ...result, points: roundPts(result.points) };
}

/** Area of a closed polygon (absolute). */
export function polygonArea(pts: Pt[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!,
      q = pts[(i + 1) % pts.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a) / 2;
}

/**
 * True when a cleaned outline still matches the drawing: on average within a
 * small fraction of its size, nowhere far off, and with about the same area.
 */
function shapeError(clean: Pt[], drawn: Pt[], S: number, minDim: number): boolean {
  if (clean.length < 3) return false;
  const a = polygonArea(clean),
    b = polygonArea(drawn);
  if (!(b > 0) || a / b < 0.82 || a / b > 1.2) return false;
  const dense = resampleUniform(clean, S / 150, true);
  let sum = 0,
    max = 0;
  for (const p of dense) {
    const d = distToPolyline(p, drawn, true);
    sum += d;
    max = Math.max(max, d);
  }
  for (const p of drawn) {
    const d = distToPolyline(p, clean, true);
    sum += d;
    max = Math.max(max, d);
  }
  const mean = sum / (dense.length + drawn.length);
  return mean <= Math.min(0.018 * S, 0.12 * minDim + 0.004 * S) && max <= Math.max(0.07 * S, 0.3 * minDim);
}

const rot = (p: Pt, a: number): Pt => [p[0] * Math.cos(a) - p[1] * Math.sin(a), p[0] * Math.sin(a) + p[1] * Math.cos(a)];

function percentile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]!;
}

/**
 * A drawn box (also when drawn a little rotated): the dominant side direction,
 * then each side at the median of the samples nearest to it. Rejects shapes that
 * don't reach their corners (ovals, pills) or that wander off the box.
 */
export function fitRectangle(pts: Pt[], S: number, minDim: number): Pt[] | null {
  const n = pts.length;
  if (n < 12) return null;
  let cs = 0,
    sn = 0,
    wt = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!,
      b = pts[(i + 1) % n]!;
    const l = dist(a, b);
    const phi = Math.atan2(b[1] - a[1], b[0] - a[0]);
    cs += Math.cos(4 * phi) * l;
    sn += Math.sin(4 * phi) * l;
    wt += l;
  }
  // sides of a box all agree on their direction modulo 90°
  if (Math.hypot(cs, sn) / (wt || 1) < 0.55) return null;
  let alpha = Math.atan2(sn, cs) / 4;
  if (Math.abs(alpha) < 6 * DEG) alpha = 0;
  const q = pts.map((p) => rot(p, -alpha));
  const xs = q.map((p) => p[0]).sort((a, b) => a - b);
  const ys = q.map((p) => p[1]).sort((a, b) => a - b);
  let x0 = percentile(xs, 0.02),
    x1 = percentile(xs, 0.98),
    y0 = percentile(ys, 0.02),
    y1 = percentile(ys, 0.98);
  for (let it = 0; it < 2; it++) {
    const side: number[][] = [[], [], [], []]; // left, right, bottom, top
    const span: number[][] = [[], [], [], []];
    for (const [x, y] of q) {
      const d = [Math.abs(x - x0), Math.abs(x - x1), Math.abs(y - y0), Math.abs(y - y1)];
      const k = d.indexOf(Math.min(...d));
      side[k]!.push(k < 2 ? x : y);
      span[k]!.push(k < 2 ? y : x);
    }
    if (side.some((s) => s.length < 3)) return null;
    const med = (v: number[]) => v.slice().sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
    [x0, x1, y0, y1] = [med(side[0]!), med(side[1]!), med(side[2]!), med(side[3]!)];
    if (it === 1) {
      // every side is actually drawn along most of its length
      const w = x1 - x0,
        h = y1 - y0;
      if (!(w > 0) || !(h > 0)) return null;
      for (let k = 0; k < 4; k++) {
        const sp = span[k]!;
        const len = k < 2 ? h : w;
        const lo = Math.min(...sp),
          hi = Math.max(...sp);
        if (hi - lo < 0.6 * len) return null;
        // ... and runs parallel to the box (a trapezoid's slanted side does not)
        const mid: Pt[] = [];
        sp.forEach((t, i) => {
          if (t > lo + 0.15 * (hi - lo) && t < hi - 0.15 * (hi - lo)) mid.push(k < 2 ? [side[k]![i]!, t] : [t, side[k]![i]!]);
        });
        if (mid.length >= 4 && len >= 0.3 * Math.max(w, h)) {
          const f = fitLine(mid);
          const along = k < 2 ? Math.abs(f.d[1]) : Math.abs(f.d[0]);
          if (along < Math.cos(7 * DEG)) return null;
        }
      }
    }
  }
  const w = x1 - x0,
    h = y1 - y0;
  const md = Math.min(w, h);
  // the outline reaches all four corners (an oval or a pill does not)
  const corners: Pt[] = [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
  for (const c of corners) {
    let best = Infinity;
    for (const p of q) best = Math.min(best, dist(p, c));
    if (best > 0.1 * md + 0.004 * S) return null;
  }
  // and stays close to the box everywhere else
  let sum = 0;
  for (const [x, y] of q) sum += Math.min(Math.abs(x - x0), Math.abs(x - x1), Math.abs(y - y0), Math.abs(y - y1));
  if (sum / q.length > 0.07 * md + 0.004 * S) return null;
  void minDim;
  return corners.map((c) => rot(c, alpha));
}

/** Index-returning RDP over a closed loop (start at the point farthest from the first). */
export function rdpClosedIdx(pts: Pt[], tol: number): number[] {
  const n = pts.length;
  let far = 0,
    fd = -1;
  for (let i = 0; i < n; i++) {
    const d = dist(pts[i]!, pts[0]!);
    if (d > fd) {
      fd = d;
      far = i;
    }
  }
  const keep = new Set<number>([0, far]);
  const rec = (a: number, b: number) => {
    // a..b going forward (wrapping)
    const len = (b - a + n) % n;
    if (len < 2) return;
    const pa = pts[a]!,
      pb = pts[b]!;
    const dx = pb[0] - pa[0],
      dy = pb[1] - pa[1];
    const l2 = dx * dx + dy * dy || 1e-12;
    let best = -1,
      bd = -1;
    for (let k = 1; k < len; k++) {
      const i = (a + k) % n;
      const p = pts[i]!;
      const t = Math.max(0, Math.min(1, ((p[0] - pa[0]) * dx + (p[1] - pa[1]) * dy) / l2));
      const d = Math.hypot(pa[0] + dx * t - p[0], pa[1] + dy * t - p[1]);
      if (d > bd) {
        bd = d;
        best = i;
      }
    }
    if (bd > tol && best >= 0) {
      keep.add(best);
      rec(a, best);
      rec(best, b);
    }
  };
  rec(0, far);
  rec(far, 0);
  return [...keep].sort((a, b) => a - b);
}

/**
 * An outline made of straight sides (a roof, a fin, a trapezoid shade, a car
 * body): its RDP corners, each side refitted as a line, corners at the line
 * intersections; sides close to horizontal / vertical are levelled.
 */
export function fitPolygon(pts: Pt[], S: number, minDim: number): { points: Pt[]; kind: CleanKind } | null {
  const n = pts.length;
  if (n < 12) return null;
  const tol = Math.max(Math.min(0.03 * S, 0.2 * minDim), 0.002);
  let idx = rdpClosedIdx(pts, tol);
  if (idx.length < 3 || idx.length > 12) return null;
  const runOf = (a: number, b: number): Pt[] => {
    const out: Pt[] = [];
    for (let i = a; ; i = (i + 1) % n) {
      out.push(pts[i]!);
      if (i === b) break;
    }
    return out;
  };
  // merge corners that hardly turn
  for (let pass = 0; pass < 4 && idx.length > 3; pass++) {
    let changed = false;
    for (let k = 0; k < idx.length && idx.length > 3; k++) {
      const a = pts[idx[(k - 1 + idx.length) % idx.length]!]!,
        b = pts[idx[k]!]!,
        c = pts[idx[(k + 1) % idx.length]!]!;
      if (turnAngle(a, b, c) < 20 * DEG) {
        idx.splice(k, 1);
        changed = true;
        k--;
      }
    }
    if (!changed) break;
  }
  if (idx.length < 3) return null;
  let runs = idx.map((a, k) => runOf(a, idx[(k + 1) % idx.length]!));
  // a hand-rounded corner shows up as a short chamfer between two sides: drop it,
  // the neighbouring sides' lines meet at the corner the person meant
  const longest = Math.max(...runs.map((r) => dist(r[0]!, r[r.length - 1]!)));
  const sideMin = Math.max(0.06 * S, 0.12 * longest);
  runs = runs.filter((r) => dist(r[0]!, r[r.length - 1]!) >= sideMin);
  if (runs.length < 3) return null;
  const lines = runs.map((run) => {
    // fit the middle of each side: its ends curve into the (rounded) corners
    const cut = Math.floor(run.length * 0.12);
    const core = run.length - 2 * cut >= 3 ? run.slice(cut, run.length - cut) : run;
    return { run, fit: fitLine(core) };
  });
  // every side must really be straight: a curve cut into RDP pieces bows by ~10% of each piece
  for (const l of lines) {
    const len = dist(l.run[0]!, l.run[l.run.length - 1]!);
    if (l.fit.maxDev > Math.max(0.045 * len, 0.004 * S) || l.fit.maxDev > 0.12 * minDim + 0.002 * S) return null;
  }
  // neighbouring sides must actually turn (else they are one side)
  for (let k = 0; k < lines.length; k++) {
    const a = lines[k]!.fit.d,
      b = lines[(k + 1) % lines.length]!.fit.d;
    if (Math.abs(a[0] * b[1] - a[1] * b[0]) < Math.sin(15 * DEG)) return null;
  }
  const dirs = lines.map((l) => {
    const a = l.run[0]!,
      b = l.run[l.run.length - 1]!;
    let d = l.fit.d;
    if ((b[0] - a[0]) * d[0] + (b[1] - a[1]) * d[1] < 0) d = [-d[0], -d[1]];
    return snapDir(d);
  });
  const verts: Pt[] = [];
  for (let k = 0; k < lines.length; k++) {
    const j = (k + 1) % lines.length;
    const p = intersectLines(lines[k]!.fit.c, dirs[k]!, lines[j]!.fit.c, dirs[j]!);
    const drawn = lines[j]!.run[0]!;
    // a wild intersection (nearly parallel sides) keeps the drawn corner
    verts.push(p && dist(p, drawn) < 0.1 * S ? p : drawn);
  }
  // each corner must be a real corner on the drawn line: it turns most of the way
  // within a short distance. A deliberately rounded corner turns gradually and stays a curve.
  const step = pathLength(pts, true) / n;
  const w = Math.max(2, Math.round((0.02 * S) / step));
  for (let k = 0; k < verts.length; k++) {
    const v = verts[k]!;
    let at = 0,
      bd = Infinity;
    pts.forEach((p, i) => {
      const d = dist(p, v);
      if (d < bd) {
        bd = d;
        at = i;
      }
    });
    const local = turnAngle(pts[(at - w + n) % n]!, pts[at]!, pts[(at + w) % n]!);
    const a = dirs[k]!,
      b = dirs[(k + 1) % dirs.length]!;
    const want = Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1])));
    if (local < 0.55 * want) return null;
  }
  return { points: verts, kind: verts.length === 4 && isBox(verts) ? "rectangle" : "polygon" };
}

function isBox(v: Pt[]): boolean {
  for (let k = 0; k < 4; k++) {
    const a = v[k]!,
      b = v[(k + 1) % 4]!,
      c = v[(k + 2) % 4]!;
    const u = sub(b, a),
      w = sub(c, b);
    const cos = (u[0] * w[0] + u[1] * w[1]) / (Math.hypot(u[0], u[1]) * Math.hypot(w[0], w[1]) || 1);
    if (Math.abs(cos) > 0.02) return false;
  }
  return true;
}

// ------------------------------------------------------------------ symmetry

function distToPolyline(p: Pt, poly: Pt[], closed: boolean): number {
  let best = Infinity;
  const n = poly.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = poly[i]!,
      b = poly[(i + 1) % n]!;
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy || 1e-12;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
    best = Math.min(best, Math.hypot(a[0] + dx * t - p[0], a[1] + dy * t - p[1]));
  }
  return best;
}

/** Mean distance between an outline and its mirror image, as a fraction of its size. */
export function asymmetry(poly: Pt[], axis: "x" | "y", c: number): number {
  const S = bboxDiag([poly]) || 1;
  const dense = resampleUniform(poly, S / 120, true);
  const refl = dense.map(([x, y]) => (axis === "x" ? [2 * c - x, y] : [x, 2 * c - y]) as Pt);
  let s = 0;
  for (const p of refl) s += distToPolyline(p, poly, true);
  return s / refl.length / S;
}

/**
 * Makes a nearly symmetric outline exactly symmetric about a vertical ("x":
 * mirrored left/right) or horizontal ("y") axis through its middle.
 */
export function symmetrize(poly: Pt[], isPolygon: boolean, limit = 0.022): { points: Pt[]; axis: "x" | "y" } | null {
  if (poly.length < 3) return null;
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  for (const [x, y] of poly) {
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  const cands = (
    [
      { axis: "x" as const, c: (x0 + x1) / 2 },
      { axis: "y" as const, c: (y0 + y1) / 2 },
    ] as const
  )
    .map((k) => ({ ...k, a: asymmetry(poly, k.axis, k.c) }))
    .sort((p, q) => p.a - q.a);
  const best = cands[0]!;
  if (!(best.a < limit)) return null;
  if (best.a < 0.0015) return null; // already symmetric
  const out = isPolygon ? symmetricPolygon(poly, best.axis, best.c) : symmetricCurve(poly, best.axis, best.c);
  return out ? { points: out, axis: best.axis } : null;
}

const reflectPt = (p: Pt, axis: "x" | "y", c: number): Pt => (axis === "x" ? [2 * c - p[0], p[1]] : [p[0], 2 * c - p[1]]);

function symmetricPolygon(poly: Pt[], axis: "x" | "y", c: number): Pt[] | null {
  const S = bboxDiag([poly]) || 1;
  const refl = poly.map((p) => reflectPt(p, axis, c));
  const match: number[] = [];
  for (const p of poly) {
    let best = -1,
      bd = Infinity;
    refl.forEach((q, j) => {
      const d = dist(p, q);
      if (d < bd) {
        bd = d;
        best = j;
      }
    });
    if (best < 0 || bd > 0.06 * S) return null;
    match.push(best);
  }
  // every corner must pair with exactly one mirrored corner
  if (match.some((j, i) => match[j] !== i)) return null;
  return poly.map((p, i) => {
    const q = refl[match[i]!]!;
    return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2] as Pt;
  });
}

function symmetricCurve(poly: Pt[], axis: "x" | "y", c: number): Pt[] | null {
  // work in a frame where the axis is vertical: u across, v along
  const toUV = (p: Pt): Pt => (axis === "x" ? [p[0] - c, p[1]] : [p[1] - c, p[0]]);
  const fromUV = (q: Pt): Pt => (axis === "x" ? [q[0] + c, q[1]] : [q[1], q[0] + c]);
  const uv = poly.map(toUV);
  const n = uv.length;
  // crossings of u = 0
  const cross: { i: number; t: number; p: Pt }[] = [];
  for (let i = 0; i < n; i++) {
    const a = uv[i]!,
      b = uv[(i + 1) % n]!;
    if ((a[0] < 0 && b[0] >= 0) || (a[0] >= 0 && b[0] < 0)) {
      const t = a[0] / (a[0] - b[0]);
      cross.push({ i, t, p: [0, a[1] + (b[1] - a[1]) * t] });
    }
  }
  if (cross.length !== 2) return null;
  const chain = (from: (typeof cross)[number], to: (typeof cross)[number]): Pt[] => {
    const out: Pt[] = [from.p];
    let i = (from.i + 1) % n;
    for (let guard = 0; guard < n; guard++) {
      out.push(uv[i]!);
      if (i === to.i) break;
      i = (i + 1) % n;
    }
    out.push(to.p);
    return out;
  };
  let A = chain(cross[0]!, cross[1]!);
  let B = chain(cross[1]!, cross[0]!);
  // A on the +u side, both running from the "top" crossing (higher v) to the other
  const side = (ch: Pt[]) => ch.reduce((s, p) => s + p[0], 0);
  if (side(A) < side(B)) [A, B] = [B, A];
  if (A[0]![1] < A[A.length - 1]![1]) A = A.reverse();
  B = B.map(([u, v]) => [-u, v] as Pt);
  if (B[0]![1] < B[B.length - 1]![1]) B = B.reverse();
  const N = 96;
  const ra = resampleN(A, N),
    rb = resampleN(B, N);
  const half: Pt[] = ra.map((p, k) => [Math.max((p[0] + rb[k]![0]) / 2, 0), (p[1] + rb[k]![1]) / 2]);
  half[0] = [0, half[0]![1]];
  half[N - 1] = [0, half[N - 1]![1]];
  const left = half
    .slice(1, -1)
    .reverse()
    .map(([u, v]) => [-u, v] as Pt);
  const full = [...half, ...left].map(fromUV);
  return simplifyClosed(full, (bboxDiag([poly]) || 1) * 0.0004);
}

function resampleN(path: Pt[], n: number): Pt[] {
  const total = pathLength(path);
  if (total <= 0) return Array.from({ length: n }, () => path[0]!);
  const out = resampleUniform(path, total / (n - 1));
  while (out.length < n) out.push(path[path.length - 1]!);
  out.length = n;
  out[n - 1] = path[path.length - 1]!;
  return out;
}

// ------------------------------------------------------------------ entry points

/** Cleans one stroke: closed loops as outlines, everything else as an open line. */
export function cleanStroke(path: Pt[], opts: CleanOptions = {}): CleanResult {
  const { points, closed } = closeNearLoop(path, opts.forceClosed);
  return closed ? cleanClosed(points, opts) : cleanOpen(points, opts);
}

/**
 * Cleans an outline drawn with one or more strokes (their ends touching):
 * the strokes are chained into one loop first.
 */
export function cleanOutline(paths: Pt[][], opts: CleanOptions = {}): CleanResult {
  const usable = paths.map(finitePts).filter((p) => p.length > 1);
  if (!usable.length) return { points: [], closed: true, kind: "raw" };
  const chained = usable.length === 1 ? usable[0]! : chainStrokes(usable);
  const { points } = closeNearLoop(chained, true);
  return cleanClosed(points, opts);
}
