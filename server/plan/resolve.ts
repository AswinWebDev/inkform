/**
 * Plan + parameter values + strokes  ->  concrete parts for the Blender worker.
 * Every number is evaluated and clamped here, so Blender only ever receives
 * plain, bounded numbers.
 */
import { evaluate, referencedNames } from "../../shared/expr.ts";
import type { ConcretePart, Num, Param, Part, Plan, Shape, Stroke } from "../../shared/plan.ts";
import { computeTransforms, type PartTransform } from "../../shared/transform.ts";
import {
  chainStrokes,
  convexHull,
  envelope,
  innerProfile,
  selfIntersects,
  simplifyTo,
  uniformTaper,
  type Pt,
} from "../../shared/geometry.ts";

const STRING_KEYS = new Set([
  "type",
  "plane",
  "axis",
  "shape",
  "caps",
  "strokes",
  "mode",
  "id",
  "name",
  "role",
  "color",
  "finish",
  "mirror",
  "closed",
  "smooth",
  "paths",
]);

function walkNames(v: unknown, out: Set<string>, key = "") {
  if (STRING_KEYS.has(key)) return;
  if (typeof v === "string") {
    for (const n of referencedNames(v)) out.add(n);
  } else if (Array.isArray(v)) {
    for (const x of v) walkNames(x, out);
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) walkNames(x, out, k);
  }
}

export interface ParamUsage {
  /** part ids each param changes */
  affects: Map<string, Set<string>>;
  /** params only used in pivot/rotate/scale/visible: previewable without Blender */
  transformOnly: Set<string>;
  /** params each part depends on */
  partParams: Map<string, Set<string>>;
}

export function paramUsage(plan: Plan): ParamUsage {
  const ids = new Set(plan.params.map((p) => p.id));
  const affects = new Map<string, Set<string>>();
  const geometry = new Set<string>();
  const transform = new Set<string>();
  const partParams = new Map<string, Set<string>>();
  for (const part of plan.parts) {
    const geo = new Set<string>();
    walkNames({ shapes: part.shapes, cut: part.cut, array: part.array }, geo);
    const tr = new Set<string>();
    walkNames({ pivot: part.pivot, move: part.move, rotate: part.rotate, scale: part.scale, visible: part.visible }, tr);
    const used = new Set<string>();
    for (const n of geo) if (ids.has(n)) (geometry.add(n), used.add(n));
    for (const n of tr) if (ids.has(n)) (transform.add(n), used.add(n));
    partParams.set(part.id, used);
    for (const n of used) {
      if (!affects.has(n)) affects.set(n, new Set());
      affects.get(n)!.add(part.id);
    }
  }
  // a parent's transform moves its attached children too
  const children = new Map<string, string[]>();
  for (const part of plan.parts) if (part.on) children.set(part.on, [...(children.get(part.on) ?? []), part.id]);
  const descend = (id: string, out: Set<string>, depth = 0) => {
    if (depth > 12) return;
    for (const c of children.get(id) ?? []) if (!out.has(c)) (out.add(c), descend(c, out, depth + 1));
  };
  for (const n of transform) {
    const set = affects.get(n);
    if (!set) continue;
    for (const id of [...set]) descend(id, set);
  }
  const transformOnly = new Set([...transform].filter((n) => !geometry.has(n)));
  return { affects, transformOnly, partParams };
}

export function defaultValues(params: Param[]): Record<string, number> {
  return Object.fromEntries(params.map((p) => [p.id, p.value]));
}

/** Clamp and round incoming values to each parameter's declared range. */
export function sanitizeValues(params: Param[], values: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of params) {
    const raw = values[p.id];
    let v = typeof raw === "number" && Number.isFinite(raw) ? raw : p.value;
    v = Math.min(Math.max(v, p.min), p.max);
    if (p.kind === "count" || p.kind === "toggle") v = Math.round(v);
    out[p.id] = v;
  }
  return out;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
const COORD = 12;

class Evaluator {
  errors: string[] = [];
  constructor(private vars: Record<string, number>) {}
  n(v: Num | undefined, fallback: number, lo = -COORD, hi = COORD): number {
    if (v === undefined || v === null) return fallback;
    try {
      return clamp(evaluate(v, this.vars), lo, hi);
    } catch (e) {
      if (this.errors.length < 20) this.errors.push(`${String(v).slice(0, 40)}: ${(e as Error).message}`);
      return fallback;
    }
  }
  v3(v: Num[] | undefined, fallback: [number, number, number], lo = -COORD, hi = COORD): [number, number, number] {
    if (!v) return fallback;
    return [this.n(v[0], fallback[0], lo, hi), this.n(v[1], fallback[1], lo, hi), this.n(v[2], fallback[2], lo, hi)];
  }
  v2(v: Num[] | undefined, fallback: [number, number], lo = -COORD, hi = COORD): [number, number] {
    if (!v) return fallback;
    return [this.n(v[0], fallback[0], lo, hi), this.n(v[1], fallback[1], lo, hi)];
  }
}

function strokePaths(ids: string[] | undefined, strokes: Map<string, Pt[]>, given?: unknown): Pt[][] {
  const cleaned = givenPaths(given);
  if (cleaned) return cleaned;
  return (ids ?? []).map((id) => strokes.get(id)).filter((p): p is Pt[] => !!p && p.length > 0);
}

/**
 * Cleaned-up stroke paths the compiler embedded in a shape (straight lines, exact circles,
 * equalised legs). Bounded like every other number Blender receives.
 */
function givenPaths(v: unknown): Pt[][] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: Pt[][] = [];
  for (const path of v.slice(0, 24)) {
    if (!Array.isArray(path)) continue;
    const pts: Pt[] = [];
    for (const p of path.slice(0, 400)) {
      if (!Array.isArray(p)) continue;
      const x = Number(p[0]),
        y = Number(p[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) pts.push([clamp(x, -COORD, COORD), clamp(y, -COORD, COORD)]);
    }
    if (pts.length > 0) out.push(pts);
  }
  return out.length ? out : null;
}

/** Trim the overshoot of a hand-drawn closed loop so it doesn't cross its start. */
function closeLoop(path: Pt[]): Pt[] {
  if (path.length < 6) return path;
  const start = path[0]!;
  let best = path.length - 1;
  let bestD = Infinity;
  for (let i = Math.floor(path.length * 0.6); i < path.length; i++) {
    const d = Math.hypot(path[i]![0] - start[0], path[i]![1] - start[1]);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return path.slice(0, best + 1);
}

/** Removes hairpin turns (pen overshoots, scribble tails) from a closed outline. */
export function despike(poly: Pt[]): Pt[] {
  let pts = poly.slice();
  for (let pass = 0; pass < 12 && pts.length > 4; pass++) {
    let removed = false;
    const out: Pt[] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[(i - 1 + pts.length) % pts.length]!;
      const b = pts[i]!;
      const c = pts[(i + 1) % pts.length]!;
      const v1 = [b[0] - a[0], b[1] - a[1]];
      const v2 = [c[0] - b[0], c[1] - b[1]];
      const l1 = Math.hypot(v1[0]!, v1[1]!);
      const l2 = Math.hypot(v2[0]!, v2[1]!);
      if (l1 < 1e-5 || l2 < 1e-5) {
        removed = true;
        continue;
      }
      const cos = (v1[0]! * v2[0]! + v1[1]! * v2[1]!) / (l1 * l2);
      if (cos < -0.82 && out.length + (pts.length - i) > 4) {
        removed = true;
        continue;
      }
      out.push(b);
    }
    pts = out;
    if (!removed) break;
  }
  return pts;
}

/** A drawn line with no enclosed area becomes a thin rod along the line instead of vanishing. */
function lineFallback(ids: string[] | undefined, strokes: Map<string, Pt[]>, z: number, radius: number, given?: unknown): Record<string, unknown> | null {
  const paths = strokePaths(ids, strokes, given);
  if (!paths.length) return null;
  const path = simplifyTo(chainStrokes(paths), 40, 0.004);
  if (path.length < 2) return null;
  return { type: "tube", points: path.map(([x, y]) => [x, y, z]), radius, radiusEnd: radius, closed: false, smooth: true, caps: "round" };
}

function polygonArea(pts: Pt[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!,
      q = pts[(i + 1) % pts.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a) / 2;
}

function outlineFromStrokes(ids: string[] | undefined, strokes: Map<string, Pt[]>, errors: string[], given?: unknown): Pt[] | null {
  const cleaned = givenPaths(given);
  const paths = cleaned ?? strokePaths(ids, strokes);
  if (!paths.length) {
    errors.push(`strokes ${ids?.join(",")} not found`);
    return null;
  }
  // a cleaned outline is already closed, smooth and spike-free: keep its exact corners and curves
  let poly = cleaned ? simplifyTo(chainStrokes(paths), 200, 0.0005) : despike(simplifyTo(closeLoop(chainStrokes(paths)), 120, 0.003));
  if (poly.length < 3) return null;
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const [x, y] of poly) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const size = Math.max(maxX - minX, maxY - minY, 1e-6);
  if (polygonArea(poly) < size * size * 0.015) return null; // a line, not an outline
  if (selfIntersects(poly)) {
    const hull = convexHull(poly);
    errors.push("outline crossed itself; used its convex outline");
    poly = hull;
  }
  return poly;
}

function resolveShape(s: Shape, E: Evaluator, strokes: Map<string, Pt[]>): Record<string, unknown> | null {
  const L = (v: Num | undefined, f: number) => E.n(v, f, 0.002, COORD); // positive length
  switch (s.type) {
    case "box":
      return {
        type: "box",
        center: E.v3(s.center, [0, 0, 0]),
        size: E.v3(s.size, [0.2, 0.2, 0.2], 0.002, COORD),
        round: E.n(s.round, 0, 0, 2),
      };
    case "ellipsoid":
      return { type: "ellipsoid", center: E.v3(s.center, [0, 0, 0]), radii: E.v3(s.radii, [0.1, 0.1, 0.1], 0.002, COORD) };
    case "cylinder":
      return {
        type: "cylinder",
        start: E.v3(s.start, [0, 0, 0]),
        end: E.v3(s.end, [0, 0.2, 0]),
        radius: L(s.radius, 0.05),
        radiusEnd: s.radiusEnd === undefined ? undefined : E.n(s.radiusEnd, 0.05, 0, COORD),
        round: E.n(s.round, 0, 0, 2),
      };
    case "torus":
      return {
        type: "torus",
        center: E.v3(s.center, [0, 0, 0]),
        axis: s.axis ?? "z",
        radius: L(s.radius, 0.2),
        thickness: L(s.thickness, 0.04),
        arc: E.n(s.arc, 360, 5, 360),
        startAngle: E.n(s.startAngle, 0, -720, 720),
      };
    case "extrude": {
      let pts: Pt[] | null = null;
      if (s.points) pts = s.points.map((p) => E.v2(p, [0, 0]));
      else pts = outlineFromStrokes(s.strokes, strokes, E.errors, s.paths);
      if ((!pts || pts.length < 3) && (s.strokes || s.paths)) return lineFallback(s.strokes, strokes, E.n(s.offset, 0), Math.max(L(s.depth, 0.1) / 2, 0.012), s.paths);
      if (!pts || pts.length < 3) return null;
      const depth = L(s.depth, 0.1);
      // a bevel wider than the shape's half-thickness folds the outline into itself
      let area = 0,
        perim = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i]!,
          b = pts[(i + 1) % pts.length]!;
        area += a[0] * b[1] - b[0] * a[1];
        perim += Math.hypot(b[0] - a[0], b[1] - a[1]);
      }
      const inradius = Math.abs(area / 2) / Math.max(perim / 2, 1e-6);
      const round = Math.min(E.n(s.round, 0, 0, 1), inradius * 0.85, depth * 0.49);
      return {
        type: "extrude",
        plane: s.plane ?? "XY",
        points: pts,
        depth,
        offset: E.n(s.offset, 0),
        round: Math.max(round, 0),
        smooth: s.smooth ?? Boolean((s.strokes || s.paths) && !s.points),
      };
    }
    case "inflate": {
      let pts: Pt[] | null = null;
      if (s.points) pts = s.points.map((p) => E.v2(p, [0, 0]));
      else pts = outlineFromStrokes(s.strokes, strokes, E.errors, s.paths);
      if ((!pts || pts.length < 3) && (s.strokes || s.paths)) return lineFallback(s.strokes, strokes, E.n(s.offset, 0), Math.min(Math.max(L(s.depth, 0.1) / 4, 0.012), 0.05), s.paths);
      if (!pts || pts.length < 3) return null;
      return {
        type: "inflate",
        plane: s.plane ?? "XY",
        points: pts,
        depth: L(s.depth, 0.2),
        offset: E.n(s.offset, 0),
        smooth: s.smooth ?? true,
      };
    }
    case "lathe": {
      const center = E.v3(s.center, [0, 0, 0]);
      let profile: Pt[] | null = null;
      const ax = s.axis ?? "y";
      if (s.profile) {
        profile = s.profile.map((p) => {
          const [r, h] = E.v2(p, [0, 0]);
          return [Math.max(r, 0), h] as Pt;
        });
      } else {
        const paths = strokePaths(s.strokes, strokes, s.paths);
        if (!paths.length) return null;
        const along = ax === "x" ? "x" : "y";
        const rows = envelope(paths, along, 32, s.range ? E.v2(s.range, [-COORD, COORD]) : undefined);
        if (rows.length < 2) return null;
        // axis position in the drawing (the other drawn coordinate)
        const all = paths.flat();
        const other = along === "y" ? 0 : 1;
        const mid =
          s.center !== undefined
            ? center[other]
            : (Math.min(...all.map((p) => p[other])) + Math.max(...all.map((p) => p[other]))) / 2;
        if (s.center === undefined) center[other] = mid;
        const base = along === "y" ? center[1] : center[0];
        profile = rows.map(([pos, lo, hi]) => {
          const twoSided = lo < mid - 0.02 && hi > mid + 0.02;
          const r = twoSided ? (hi - lo) / 2 : Math.max(Math.abs(hi - mid), Math.abs(lo - mid));
          return [Math.max(r, 0), pos - base] as Pt;
        });
      }
      if (!profile || profile.length < 2) return null;
      // a fill (coffee in a mug): the solid inside this surface, kept off its walls and
      // between two heights; the numbers are clamped here like every other
      if (s.inner !== undefined || s.clip !== undefined) {
        const inner = E.n(s.inner, 0, 0, 1);
        const clip = s.clip ? E.v2(s.clip, [-COORD, COORD]) : undefined;
        const lo = clip ? Math.min(clip[0], clip[1]) : undefined;
        const hi = clip ? Math.max(clip[0], clip[1]) : undefined;
        profile = innerProfile(profile, inner, lo, hi);
        if (profile.length < 2) return null;
        return { type: "lathe", axis: ax, center, profile, wall: 0, smooth: false };
      }
      return {
        type: "lathe",
        axis: ax,
        center,
        profile,
        wall: E.n(s.wall, 0, 0, 1),
        smooth: s.smooth ?? Boolean(s.profile),
      };
    }
    case "loft": {
      const ax = s.axis ?? "x";
      let sections: { at: number; size: [number, number]; center: [number, number] }[] = [];
      if (s.sections) {
        sections = s.sections.map((sec) => ({
          at: E.n(sec.at, 0),
          size: E.v2(sec.size, [0.1, 0.1], 0, COORD),
          center: E.v2(sec.center, [0, 0]),
        }));
      } else {
        const paths = strokePaths(s.strokes, strokes, s.paths);
        if (!paths.length) return null;
        const ratio = E.n(s.depthRatio, 1, 0.05, 5);
        const along = ax === "y" ? "y" : "x";
        const rows = envelope(paths, along, 24, s.range ? E.v2(s.range, [-COORD, COORD]) : undefined);
        const widest = Math.max(...rows.map(([, lo, hi]) => hi - lo), 0.005);
        sections = rows.map(([pos, lo, hi], i) => {
          const ext = Math.max(hi - lo, 0.005);
          // a vehicle keeps its width along its length, rounded off toward nose and tail
          let deep = ext * ratio;
          if (s.uniform) deep = Math.max(widest * ratio * uniformTaper(i, rows.length), ext * 0.6);
          // axis x -> other axes (y, z); axis y -> (x, z)
          return { at: pos, size: [ext, deep] as [number, number], center: [(hi + lo) / 2, 0] as [number, number] };
        });
        // taper the very ends so stroke lofts close softly
        if (sections.length > 3) {
          const first = sections[0]!;
          const last = sections[sections.length - 1]!;
          const step = (last.at - first.at) / (sections.length - 1);
          sections.unshift({ at: first.at - step * 0.35, size: [first.size[0] * 0.55, first.size[1] * 0.55], center: first.center });
          sections.push({ at: last.at + step * 0.35, size: [last.size[0] * 0.55, last.size[1] * 0.55], center: last.center });
        }
      }
      if (sections.length < 2) return null;
      return { type: "loft", axis: ax, sections, shape: s.shape ?? "ellipse", smooth: s.smooth ?? true };
    }
    case "tube": {
      let pts: [number, number, number][] | null = null;
      if (s.points) pts = s.points.map((p) => E.v3(p, [0, 0, 0]));
      else {
        const paths = strokePaths(s.strokes, strokes, s.paths);
        if (!paths.length) return null;
        const z = E.n(s.z, 0);
        pts = simplifyTo(chainStrokes(paths), 48, 0.004).map(([x, y]) => [x, y, z]);
      }
      if (!pts || pts.length < 2) return null;
      return {
        type: "tube",
        points: pts,
        radius: L(s.radius, 0.04),
        radiusEnd: s.radiusEnd === undefined ? undefined : E.n(s.radiusEnd, 0.04, 0, COORD),
        closed: s.closed ?? false,
        smooth: s.smooth ?? true,
        caps: s.caps ?? "round",
      };
    }
  }
  return null;
}

/** Shapes with every number evaluated (for the compiler's own measurements; nothing is built). */
export function resolveShapes(shapes: Shape[], strokes: Map<string, Pt[]>, values: Record<string, number> = {}): Record<string, unknown>[] {
  const E = new Evaluator(values);
  return shapes.map((s) => resolveShape(s, E, strokes)).filter((s): s is Record<string, unknown> => !!s);
}

export function strokeMap(strokes: Stroke[]): Map<string, Pt[]> {
  return new Map(strokes.map((s) => [s.id, s.points as Pt[]]));
}

export function planTransforms(plan: Plan, values: Record<string, number>): Map<string, PartTransform> {
  return computeTransforms(plan.parts, values);
}

export function resolvePart(
  part: Part,
  values: Record<string, number>,
  strokes: Map<string, Pt[]>,
  transform?: PartTransform,
): { concrete: ConcretePart; errors: string[] } {
  const E = new Evaluator(values);
  const shapes = part.shapes.map((s) => resolveShape(s, E, strokes)).filter((s): s is Record<string, unknown> => !!s);
  const cut = (part.cut ?? []).map((s) => resolveShape(s, E, strokes)).filter((s): s is Record<string, unknown> => !!s);
  let array: Record<string, unknown> | null = null;
  if (part.array) {
    const count = Math.round(E.n(part.array.count, 1, 1, 48));
    array =
      part.array.mode === "radial"
        ? {
            mode: "radial",
            count,
            axis: part.array.axis ?? "y",
            center: E.v3(part.array.center, [0, 0, 0]),
            angle: E.n(part.array.angle, 360, -720, 720),
          }
        : { mode: "linear", count, step: E.v3(part.array.step, [0.2, 0, 0], -4, 4) };
  }
  const visible = part.visible === undefined ? true : E.n(part.visible, 1, -1e6, 1e6) > 0.5;
  const t = transform ?? computeTransforms([part], values).get(part.id)!;
  const concrete: ConcretePart = {
    id: part.id,
    shapes,
    cut: cut.length ? cut : undefined,
    mirror: part.mirror ?? null,
    array,
    smooth: part.smooth ?? 0,
    material: { color: part.color, finish: part.finish },
    pivot: part.pivot ? t.pivot : undefined,
    move: t.move,
    rotate: t.rotate,
    scale: t.scale,
    visible: visible && shapes.length > 0,
  };
  return { concrete, errors: E.errors };
}

export function resolvePlan(plan: Plan, values: Record<string, number>, strokes: Stroke[]) {
  const sm = strokeMap(strokes);
  const transforms = planTransforms(plan, values);
  return plan.parts.map((p) => resolvePart(p, values, sm, transforms.get(p.id)));
}

/** Stable key of a concrete part: identical keys produce identical geometry. */
export function partKey(c: ConcretePart): string {
  return JSON.stringify(c);
}
