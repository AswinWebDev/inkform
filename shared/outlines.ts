/**
 * Named 2D outlines (heart, star, cloud…), generated exactly instead of guessed point by
 * point. Used by model-written custom shapes ({"type":"inflate","outline":"heart",...}),
 * so a heart balloon is a real heart, and by the drawing pad's shape tools.
 * Every outline is closed (last point != first), counter-clockwise, and spans -1..1 on
 * both axes before scaling.
 */
export const OUTLINES = ["heart", "star", "circle", "teardrop", "cloud", "rounded_rect", "crescent", "leaf", "diamond", "triangle", "hexagon"] as const;
export type OutlineName = (typeof OUTLINES)[number];

type P2 = [number, number];

export function isOutline(v: unknown): v is OutlineName {
  return typeof v === "string" && (OUTLINES as readonly string[]).includes(v);
}

function ring(n: number, f: (t: number) => P2): P2[] {
  return Array.from({ length: n }, (_, i) => f((i / n) * Math.PI * 2));
}

function regular(sides: number, rot = Math.PI / 2): P2[] {
  return ring(sides, (t) => [Math.cos(t + rot), Math.sin(t + rot)]);
}

/** -1..1 on both axes, counter-clockwise */
function normalise(pts: P2[]): P2[] {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const sx = 2 / Math.max(x1 - x0, 1e-9);
  const sy = 2 / Math.max(y1 - y0, 1e-9);
  const out = pts.map(([x, y]) => [(x - x0) * sx - 1, (y - y0) * sy - 1] as P2);
  let area = 0;
  for (let i = 0; i < out.length; i++) {
    const [a, b] = [out[i]!, out[(i + 1) % out.length]!];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area < 0 ? out.reverse() : out;
}

/** The outline's points in -1..1 (y up). `points` (star) and `round` (rounded_rect) tune it. */
export function unitOutline(name: OutlineName, opts: { points?: number; round?: number; n?: number } = {}): P2[] {
  const n = opts.n ?? 72;
  switch (name) {
    case "heart":
      return normalise(
        ring(n, (t) => [16 * Math.sin(t) ** 3, 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)]),
      );
    case "star": {
      const k = Math.max(3, Math.min(12, Math.round(opts.points ?? 5)));
      const pts: P2[] = [];
      for (let i = 0; i < k * 2; i++) {
        const r = i % 2 === 0 ? 1 : 0.45;
        const t = Math.PI / 2 + (i * Math.PI) / k;
        pts.push([r * Math.cos(t), r * Math.sin(t)]);
      }
      return normalise(pts);
    }
    case "circle":
      return normalise(ring(n, (t) => [Math.cos(t), Math.sin(t)]));
    case "teardrop":
      // round at the bottom, a point at the top
      return normalise(ring(n, (t) => [Math.sin(t) * Math.abs(Math.sin(t / 2)), Math.cos(t + Math.PI)]).map(([x, y]) => [x, -y] as P2));
    case "cloud":
      return normalise(
        ring(n * 2, (t) => {
          const r = 1 + 0.13 * Math.abs(Math.cos(3.5 * t));
          return [1.35 * r * Math.cos(t), Math.max(r * Math.sin(t), -0.55)];
        }),
      );
    case "rounded_rect": {
      const r = Math.max(0.02, Math.min(1, opts.round ?? 0.3));
      const pts: P2[] = [];
      const corners: [number, number, number][] = [
        [1 - r, 1 - r, 0],
        [-1 + r, 1 - r, Math.PI / 2],
        [-1 + r, -1 + r, Math.PI],
        [1 - r, -1 + r, (3 * Math.PI) / 2],
      ];
      const per = Math.max(4, Math.round(n / 8));
      for (const [cx, cy, a0] of corners)
        for (let i = 0; i <= per; i++) {
          const t = a0 + (i / per) * (Math.PI / 2);
          pts.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
        }
      return normalise(pts);
    }
    case "crescent": {
      // outer circle from the top round the left to the bottom, inner circle back
      const pts: P2[] = [];
      const m = Math.round(n / 2);
      for (let i = 0; i <= m; i++) {
        const t = Math.PI / 2 + (i / m) * Math.PI;
        pts.push([Math.cos(t), Math.sin(t)]);
      }
      for (let i = m - 1; i > 0; i--) {
        const t = Math.PI / 2 + (i / m) * Math.PI;
        pts.push([0.45 + 0.85 * Math.cos(t), 0.92 * Math.sin(t)]);
      }
      return normalise(pts);
    }
    case "leaf":
      // pointed at both ends
      return normalise(ring(n, (t) => [0.5 * Math.sign(Math.sin(t)) * Math.abs(Math.sin(t)) ** 1.5, Math.cos(t)]));
    case "diamond":
      return normalise([
        [0, 1],
        [-1, 0],
        [0, -1],
        [1, 0],
      ]);
    case "triangle":
      return normalise(regular(3));
    case "hexagon":
      return normalise(regular(6, 0));
  }
}

/** The outline scaled to `size` ([w, h]) around `center` ([u, v]). */
export function outlinePoints(name: OutlineName, center: P2, size: P2, opts: { points?: number; round?: number; n?: number } = {}): P2[] {
  const [w, h] = [Math.abs(size[0]) / 2, Math.abs(size[1]) / 2];
  return unitOutline(name, opts).map(([x, y]) => [round4(center[0] + x * w), round4(center[1] + y * h)] as P2);
}

const round4 = (v: number) => Math.round(v * 10000) / 10000;
