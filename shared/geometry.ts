import type { Stroke } from "./plan.ts";

export type Pt = [number, number];

export interface RawStroke {
  id?: string;
  points: number[][]; // [x, y] or [x, y, pressure] in canvas pixels (y down)
  /** what the line is ("head", "left arm"): only plain words survive (see strokeLabel) */
  label?: string;
  /** a limb's full thickness, canvas pixels */
  width?: number;
}

/** A stroke's name as the vision model may read it: letters, spaces and brackets, at most 48 characters. */
export function strokeLabel(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim().replace(/\s+/g, " ").slice(0, 48);
  return /^[A-Za-z][A-Za-z ()-]*$/.test(t) ? t : undefined;
}

/**
 * Converts canvas strokes (pixels, y down) into the plan's drawing frame:
 * centred on the drawing's bounding box, y up, longest side spanning -1..1.
 */
export function normalizeStrokes(raw: RawStroke[]): { strokes: Stroke[]; scale: number } {
  const clean = raw
    .map((s, i) => ({
      id: s.id && /^s\d{1,4}$/.test(s.id) ? s.id : `s${i + 1}`,
      points: (s.points ?? [])
        .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
        .map((p) => [Number(p[0]), Number(p[1])] as Pt),
      label: strokeLabel(s.label),
      width: typeof s.width === "number" && Number.isFinite(s.width) && s.width > 0 ? s.width : undefined,
    }))
    .filter((s) => s.points.length > 0);
  // re-number so ids are compact and unique
  clean.forEach((s, i) => (s.id = `s${i + 1}`));
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const s of clean)
    for (const [x, y] of s.points) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  const w = Math.max(maxX - minX, 1e-6);
  const h = Math.max(maxY - minY, 1e-6);
  const scale = 2 / Math.max(w, h);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const strokes: Stroke[] = clean.map((s) => ({
    id: s.id,
    points: s.points.map(([x, y]) => [round((x - cx) * scale, 4), round(-(y - cy) * scale, 4)] as Pt),
    ...(s.label ? { label: s.label } : {}),
    ...(s.width ? { width: round(Math.min(s.width * scale, 2), 4) } : {}),
  }));
  return { strokes, scale };
}

export function round(v: number, d = 3): number {
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

/** Ramer–Douglas–Peucker polyline simplification. */
export function simplify(points: Pt[], tolerance: number): Pt[] {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = points[a]!;
    const [bx, by] = points[b]!;
    const dx = bx - ax,
      dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-12;
    let maxD = -1,
      idx = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = points[i]!;
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
      const qx = ax + t * dx - px,
        qy = ay + t * dy - py;
      const d = qx * qx + qy * qy;
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > tolerance * tolerance && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Simplify until at most maxPoints remain. */
export function simplifyTo(points: Pt[], maxPoints: number, startTol = 0.004): Pt[] {
  let tol = startTol;
  let out = simplify(points, tol);
  while (out.length > maxPoints && tol < 1) {
    tol *= 1.6;
    out = simplify(points, tol);
  }
  return out;
}

export function strokeLength(points: Pt[]): number {
  let l = 0;
  for (let i = 1; i < points.length; i++) l += Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![1] - points[i - 1]![1]);
  return l;
}

/**
 * Joins several strokes into one path, greedily attaching the nearest
 * endpoint (reversing strokes as needed). Used to turn a drawn outline made of
 * several pen strokes into a closed polygon.
 */
export function chainStrokes(paths: Pt[][]): Pt[] {
  const remaining = paths.filter((p) => p.length > 0).map((p) => p.slice());
  if (remaining.length === 0) return [];
  // start with the longest stroke
  remaining.sort((a, b) => strokeLength(b) - strokeLength(a));
  const out = remaining.shift()!;
  while (remaining.length) {
    const end = out[out.length - 1]!;
    let best = 0,
      bestD = Infinity,
      reverse = false;
    remaining.forEach((p, i) => {
      const d0 = dist(end, p[0]!);
      const d1 = dist(end, p[p.length - 1]!);
      if (d0 < bestD) {
        bestD = d0;
        best = i;
        reverse = false;
      }
      if (d1 < bestD) {
        bestD = d1;
        best = i;
        reverse = true;
      }
    });
    const next = remaining.splice(best, 1)[0]!;
    out.push(...(reverse ? next.reverse() : next));
  }
  return out;
}

function dist(a: Pt, b: Pt) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** Densify a polyline so no segment is longer than maxSeg. */
export function densify(points: Pt[], maxSeg: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    out.push(a);
    const b = points[i + 1];
    if (!b) break;
    const d = dist(a, b);
    const n = Math.floor(d / maxSeg);
    for (let k = 1; k <= n; k++) {
      const t = k / (n + 1);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

/**
 * Silhouette envelope along an axis: for each bin along `along` ("x" or "y"),
 * the min and max of the other coordinate over every piece of the strokes that
 * passes through the bin (segments are clipped to it, so a small shape with steep
 * sides still has both of its sides in every bin). Empty bins are interpolated.
 * Returns rows of [position, lo, hi].
 */
export function envelope(
  paths: Pt[][],
  along: "x" | "y",
  bins = 22,
  range?: [number, number],
): [number, number, number][] {
  const ai = along === "x" ? 0 : 1;
  const bi = 1 - ai;
  let lo = Infinity,
    hi = -Infinity;
  for (const path of paths)
    for (const p of path) {
      lo = Math.min(lo, p[ai]!);
      hi = Math.max(hi, p[ai]!);
    }
  if (range) {
    lo = Math.max(lo, Math.min(range[0], range[1]));
    hi = Math.min(hi, Math.max(range[0], range[1]));
  }
  if (!(hi > lo)) return [];
  const rows: ([number, number, number] | null)[] = [];
  for (let b = 0; b < bins; b++) {
    const a0 = lo + ((hi - lo) * b) / bins;
    const a1 = lo + ((hi - lo) * (b + 1)) / bins;
    let mn = Infinity,
      mx = -Infinity;
    const take = (v: number) => {
      mn = Math.min(mn, v);
      mx = Math.max(mx, v);
    };
    for (const path of paths) {
      if (path.length === 1) {
        const p = path[0]!;
        if (p[ai]! >= a0 && p[ai]! <= a1) take(p[bi]!);
        continue;
      }
      for (let i = 1; i < path.length; i++) {
        const p = path[i - 1]!;
        const q = path[i]!;
        const pa = p[ai]!;
        const qa = q[ai]!;
        if (Math.max(pa, qa) < a0 || Math.min(pa, qa) > a1) continue;
        if (pa === qa) {
          take(p[bi]!);
          take(q[bi]!);
          continue;
        }
        // the part of the segment inside the bin
        const t0 = (a0 - pa) / (qa - pa);
        const t1 = (a1 - pa) / (qa - pa);
        const ta = Math.max(0, Math.min(t0, t1));
        const tb = Math.min(1, Math.max(t0, t1));
        take(p[bi]! + (q[bi]! - p[bi]!) * ta);
        take(p[bi]! + (q[bi]! - p[bi]!) * tb);
      }
    }
    rows.push(Number.isFinite(mn) ? [(a0 + a1) / 2, mn, mx] : null);
  }
  // interpolate gaps
  const known = rows.map((r, i) => (r ? i : -1)).filter((i) => i >= 0);
  if (known.length === 0) return [];
  const filled = rows.map((r, i) => {
    if (r) return r;
    const prev = [...known].reverse().find((k) => k < i);
    const next = known.find((k) => k > i);
    const pos = lo + ((hi - lo) * (i + 0.5)) / bins;
    if (prev === undefined) return [pos, rows[next!]![1], rows[next!]![2]] as [number, number, number];
    if (next === undefined) return [pos, rows[prev]![1], rows[prev]![2]] as [number, number, number];
    const t = (i - prev) / (next - prev);
    const a = rows[prev]!,
      b = rows[next]!;
    return [pos, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t] as [number, number, number];
  });
  // light smoothing of the extents
  return filled.map((r, i) => {
    const a = filled[Math.max(i - 1, 0)]!;
    const c = filled[Math.min(i + 1, filled.length - 1)]!;
    return [r[0], (a[1] + 2 * r[1] + c[1]) / 4, (a[2] + 2 * r[2] + c[2]) / 4];
  });
}

export function pointInPolygon(p: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi + 1e-12) + xi) inside = !inside;
  }
  return inside;
}

/** True when any two non-adjacent edges of the closed polygon cross. */
export function selfIntersects(poly: Pt[]): boolean {
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i]!,
      b = poly[(i + 1) % n]!;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = poly[j]!,
        d = poly[(j + 1) % n]!;
      if (segmentsCross(a, b, c, d)) return true;
    }
  }
  return false;
}

function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o = (p: Pt, q: Pt, r: Pt) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b);
}

/** Convex hull (monotone chain), counter-clockwise. */
export function convexHull(points: Pt[]): Pt[] {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Pt[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/**
 * Depth factor of a uniform-width body (a vehicle) at section i of n: full width
 * in the middle, rounded off over the last 28% toward nose and tail.
 */
export function uniformTaper(i: number, n: number): number {
  const u = n > 1 ? Math.abs((2 * i) / (n - 1) - 1) : 0;
  return u > 0.72 ? 0.5 + 0.5 * Math.sqrt(Math.max(0, 1 - ((u - 0.72) / 0.28) ** 2)) : 1;
}

/** Distance from (r, h) to the polyline `profile` (points [radius, height] in order). */
function distToProfile(r: number, h: number, profile: Pt[]): number {
  let best = Infinity;
  for (let i = 0; i + 1 < profile.length; i++) {
    const [ar, ah] = profile[i]!;
    const [br, bh] = profile[i + 1]!;
    const dr = br - ar,
      dh = bh - ah;
    const t = Math.max(0, Math.min(1, ((r - ar) * dr + (h - ah) * dh) / (dr * dr + dh * dh || 1e-12)));
    best = Math.min(best, Math.hypot(r - ar - t * dr, h - ah - t * dh));
  }
  if (profile.length === 1) best = Math.hypot(r - profile[0]![0], h - profile[0]![1]);
  return best;
}

/** Whether the level line at height h between radius a and b crosses the polyline. */
function crossesProfile(a: number, b: number, h: number, profile: Pt[]): boolean {
  for (let i = 0; i + 1 < profile.length; i++) {
    const [pr, ph] = profile[i]!;
    const [qr, qh] = profile[i + 1]!;
    if ((ph - h) * (qh - h) > 0) continue;
    if (ph === qh) {
      if (Math.max(pr, qr) >= a && Math.min(pr, qr) <= b) return true;
      continue;
    }
    const rc = pr + ((qr - pr) * (h - ph)) / (qh - ph);
    if (rc >= a && rc <= b) return true;
  }
  return false;
}

/**
 * The solid that fills the inside of a revolved surface (a cup's cavity), between the heights
 * `lo` and `hi`: at every height, the widest radius reachable from the axis that stays `inner`
 * away from the surface (its wall thickness plus a hair). `profile` is the surface as
 * [radius, height] points in order (a lathe profile); the answer is [radius, height] points
 * from `lo` up to `hi`, sampled at the surface's own heights and in between, so the filled
 * solid never pokes through the wall or rises above the rim, whatever shape the cup has.
 */
export function innerProfile(profile: Pt[], inner: number, lo?: number, hi?: number): Pt[] {
  const prof = profile.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])).map(([r, h]) => [Math.max(r, 0), h] as Pt);
  if (prof.length < 2) return [];
  const hs = prof.map((p) => p[1]);
  const hMin = Math.min(...hs),
    hMax = Math.max(...hs);
  const a = Math.min(Math.max(lo ?? hMin, hMin), hMax);
  const b = Math.min(Math.max(hi ?? hMax, hMin), hMax);
  if (!(b - a > 1e-4)) return [];
  const rMax = Math.max(...prof.map((p) => p[0]), 1e-3);
  const d = Math.max(inner, 1e-4);
  // the surface's own heights inside (a, b), the two ends, and points in between
  const marks = [...new Set([a, b, ...hs.filter((h) => h > a && h < b)])].sort((x, y) => x - y);
  const maxStep = Math.max((hMax - hMin) / 40, 1e-3);
  const heights: number[] = [];
  for (let i = 0; i < marks.length; i++) {
    heights.push(marks[i]!);
    const next = marks[i + 1];
    if (next === undefined) break;
    const k = Math.min(Math.ceil((next - marks[i]!) / maxStep), 48);
    for (let j = 1; j < k; j++) heights.push(marks[i]! + ((next - marks[i]!) * j) / k);
  }
  // march out from the axis; a step never jumps over the band around the wall
  const step = Math.max(Math.min(rMax / 64, d * 0.9), rMax / 400);
  const reach = (h: number): number => {
    const bad = (from: number, r: number) => distToProfile(r, h, prof) < d || crossesProfile(from, r, h, prof);
    if (bad(0, 0)) return 0;
    let ok = 0;
    for (let r = step; r <= rMax + d + step; r += step) {
      if (!bad(ok, r)) {
        ok = r;
        continue;
      }
      let hiR = r;
      for (let k = 0; k < 24; k++) {
        const mid = (ok + hiR) / 2;
        if (bad(ok, mid)) hiR = mid;
        else ok = mid;
      }
      return ok;
    }
    return ok;
  };
  let out: Pt[] = heights.map((h) => [Math.round(reach(h) * 1e5) / 1e5, h] as Pt);
  // a closed bottom (or top) leaves no room near it: the fill starts (ends) flat where there is
  // room, rather than as a point whose cone would cut into the floor
  while (out.length && out[0]![0] <= 1e-4) out = out.slice(1);
  while (out.length && out[out.length - 1]![0] <= 1e-4) out = out.slice(0, -1);
  return out.length >= 2 ? out : [];
}
