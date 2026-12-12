/**
 * Pieces the model invents (a balloon's neck, knot and string, a fan's stand and base) are
 * placed from its own numbers, and those can leave them hanging in the air next to the thing
 * they belong to: a neck under a heart whose tip is higher than the box it was framed in, a
 * stand behind a hub that is thinner than the model guessed.
 *
 * This pass finds groups of invented pieces that touch each other but nothing else and moves
 * each group, as one, until it meets its parent. It only translates the pieces' own numbers in
 * the plan frame (recipe and part shapes, pivot, radial-array centre); nothing reaches Blender
 * that isn't a number. Parts drawn with the person's strokes never move, decorations are left
 * to `stick_to_parent`, and things that float on purpose (sparks, steam, a shadow) stay put.
 */
import type { ConcretePart, Part, Plan, Stroke, Vec3 } from "../../shared/plan.ts";
import type { Recipe } from "../../shared/recipe.ts";
import { applyTransform, rotationMatrix, type PartTransform, type V3 } from "../../shared/transform.ts";
import { planTransforms, resolvePart, strokeMap } from "./resolve.ts";
import { nameWords, sticksByName } from "./stick.ts";

/** pieces that hover apart from what they belong to */
export const FLOAT_WORDS = [
  "spark", "sparkle", "glow", "aura", "halo", "steam", "smoke", "vapor", "vapour", "mist", "fog", "cloud", "bubble",
  "drop", "droplet", "raindrop", "rain", "snow", "snowflake", "flake", "splash", "spray", "shadow", "reflection",
  "ray", "beam", "orbit", "moon", "satellite", "sun", "note", "zzz", "particle", "dust", "ember", "firefly", "bird",
  "bee", "butterfly", "trail", "motion", "whoosh", "wind", "breeze", "sound", "puff", "thought", "speech", "ghost",
  "floating", "flying", "hovering",
];

type Box = { lo: V3; hi: V3 };

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const num = (v: unknown, f = 0) => (isNum(v) ? v : f);
const v3 = (v: unknown, f: V3 = [0, 0, 0]): V3 => (Array.isArray(v) ? [num(v[0], f[0]), num(v[1], f[1]), num(v[2], f[2])] : f);

// ------------------------------------------------------------------ sampling

/** frame (axis, u, v) of revolve/loft axes, as `axis_frame` in blender/worker.py */
function axisFrame(axis: unknown): [V3, V3, V3] {
  if (axis === "x") return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  if (axis === "z") return [[0, 0, 1], [1, 0, 0], [0, 1, 0]];
  return [[0, 1, 0], [1, 0, 0], [0, 0, 1]];
}

/** plane (u, v, normal) as PLANE_AXES in blender/worker.py; the slab centre sits at |n| * offset */
function planeFrame(plane: unknown): [V3, V3, V3] {
  if (plane === "XZ") return [[1, 0, 0], [0, 0, 1], [0, -1, 0]];
  if (plane === "ZY") return [[0, 0, 1], [0, 1, 0], [-1, 0, 0]];
  return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
}

const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mulS = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function ring(c: V3, u: V3, v: V3, r: number, n: number, out: V3[]) {
  for (let k = 0; k < n; k++) {
    const t = (k / n) * Math.PI * 2;
    out.push(add(c, add(mulS(u, Math.cos(t) * r), mulS(v, Math.sin(t) * r))));
  }
}

/** two unit vectors across a direction */
function across(d: V3): [V3, V3] {
  const a = len(d) > 1e-9 ? mulS(d, 1 / len(d)) : ([0, 1, 0] as V3);
  const ref: V3 = Math.abs(a[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = cross(a, ref);
  const ul = len(u) || 1;
  const un = mulS(u, 1 / ul);
  return [un, cross(a, un)];
}

function inPolygon(x: number, y: number, poly: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = [num(poly[i]![0]), num(poly[i]![1])];
    const [xj, yj] = [num(poly[j]![0]), num(poly[j]![1])];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi) inside = !inside;
  }
  return inside;
}

function distToPolygon(x: number, y: number, poly: number[][]): number {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = [num(poly[i]![0]), num(poly[i]![1])];
    const [bx, by] = [num(poly[(i + 1) % poly.length]![0]), num(poly[(i + 1) % poly.length]![1])];
    const dx = bx - ax,
      dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1e-12)));
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
}

/** Points on the surface of one resolved shape, in the plan frame before the part's transform. */
export function sampleShape(s: Record<string, unknown>): V3[] {
  const out: V3[] = [];
  switch (s.type) {
    case "box": {
      const c = v3(s.center);
      const h = mulS(v3(s.size, [0.2, 0.2, 0.2]), 0.5);
      const n = 6;
      for (let a = 0; a <= n; a++)
        for (let b = 0; b <= n; b++) {
          const u = (a / n) * 2 - 1,
            w = (b / n) * 2 - 1;
          for (const sg of [-1, 1]) {
            out.push([c[0] + sg * h[0], c[1] + u * h[1], c[2] + w * h[2]]);
            out.push([c[0] + u * h[0], c[1] + sg * h[1], c[2] + w * h[2]]);
            out.push([c[0] + u * h[0], c[1] + w * h[1], c[2] + sg * h[2]]);
          }
        }
      break;
    }
    case "ellipsoid": {
      const c = v3(s.center);
      const r = v3(s.radii, [0.1, 0.1, 0.1]);
      for (let i = 0; i <= 12; i++) {
        const phi = (i / 12) * Math.PI;
        for (let k = 0; k < 24; k++) {
          const th = (k / 24) * Math.PI * 2;
          out.push([c[0] + r[0] * Math.sin(phi) * Math.cos(th), c[1] + r[1] * Math.cos(phi), c[2] + r[2] * Math.sin(phi) * Math.sin(th)]);
          if (i === 0 || i === 12) break;
        }
      }
      break;
    }
    case "cylinder": {
      const a = v3(s.start),
        b = v3(s.end, [0, 0.2, 0]);
      const r0 = num(s.radius, 0.05),
        r1 = isNum(s.radiusEnd) ? s.radiusEnd : r0;
      const [u, v] = across(sub(b, a));
      const steps = 10;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        ring(add(a, mulS(sub(b, a), t)), u, v, r0 + (r1 - r0) * t, 16, out);
      }
      for (const [c, r] of [[a, r0], [b, r1]] as [V3, number][]) {
        out.push(c);
        ring(c, u, v, r * 0.5, 8, out);
      }
      break;
    }
    case "tube": {
      const pts = (Array.isArray(s.points) ? s.points : []).map((p) => v3(p));
      if (!pts.length) break;
      const r0 = num(s.radius, 0.04),
        r1 = isNum(s.radiusEnd) ? s.radiusEnd : r0;
      let total = 0;
      const lens = [0];
      for (let i = 1; i < pts.length; i++) lens.push((total += len(sub(pts[i]!, pts[i - 1]!))));
      for (let i = 0; i < pts.length; i++) {
        const dir = sub(pts[Math.min(i + 1, pts.length - 1)]!, pts[Math.max(i - 1, 0)]!);
        const [u, v] = across(dir);
        const r = r0 + (r1 - r0) * (total ? lens[i]! / total : 0);
        ring(pts[i]!, u, v, r, 12, out);
        if (i > 0) {
          // in between sparse points
          const mid = mulS(add(pts[i]!, pts[i - 1]!), 0.5);
          ring(mid, u, v, r, 12, out);
        }
      }
      // round caps: the ends reach one radius further
      if (s.caps !== "flat" && pts.length >= 2) {
        const ends: [V3, V3, number][] = [
          [pts[0]!, sub(pts[0]!, pts[1]!), r0],
          [pts[pts.length - 1]!, sub(pts[pts.length - 1]!, pts[pts.length - 2]!), r1],
        ];
        for (const [p, d, r] of ends) if (len(d) > 1e-9) out.push(add(p, mulS(d, r / len(d))));
      }
      break;
    }
    case "torus": {
      const c = v3(s.center);
      const R = num(s.radius, 0.2),
        t = num(s.thickness, 0.04);
      const [, u, v] = axisFrame(s.axis ?? "z");
      const [ax] = axisFrame(s.axis ?? "z");
      const arc = (num(s.arc, 360) * Math.PI) / 180;
      const start = (num(s.startAngle, 0) * Math.PI) / 180;
      for (let k = 0; k <= 32; k++) {
        const th = start + (arc * k) / 32;
        const dir: V3 = add(mulS(u, Math.cos(th)), mulS(v, Math.sin(th)));
        ring(add(c, mulS(dir, R)), dir, ax, t, 10, out);
      }
      break;
    }
    case "extrude":
    case "inflate": {
      const poly = (Array.isArray(s.points) ? s.points : []) as number[][];
      if (poly.length < 3) break;
      const [u, v, n] = planeFrame(s.plane);
      const off = num(s.offset);
      const origin: V3 = [Math.abs(n[0]) * off, Math.abs(n[1]) * off, Math.abs(n[2]) * off];
      const half = num(s.depth, 0.1) / 2;
      const at = (x: number, y: number, z: number): V3 => add(origin, add(mulS(u, x), add(mulS(v, y), mulS(n, z))));
      // the rim (densified), then a grid across both faces
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!,
          b = poly[(i + 1) % poly.length]!;
        const seg = Math.hypot(num(b[0]) - num(a[0]), num(b[1]) - num(a[1]));
        const k = Math.max(1, Math.min(8, Math.ceil(seg / 0.04)));
        for (let j = 0; j < k; j++) {
          const x = num(a[0]) + ((num(b[0]) - num(a[0])) * j) / k;
          const y = num(a[1]) + ((num(b[1]) - num(a[1])) * j) / k;
          if (s.type === "inflate") out.push(at(x, y, 0));
          else for (const z of [-half, 0, half]) out.push(at(x, y, z));
        }
      }
      const xs = poly.map((p) => num(p[0])),
        ys = poly.map((p) => num(p[1]));
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      const n2 = 16;
      const inside: [number, number, number][] = [];
      for (let a = 0; a <= n2; a++)
        for (let b = 0; b <= n2; b++) {
          const x = x0 + ((x1 - x0) * a) / n2,
            y = y0 + ((y1 - y0) * b) / n2;
          if (inPolygon(x, y, poly)) inside.push([x, y, s.type === "inflate" ? distToPolygon(x, y, poly) : 0]);
        }
      const dmax = Math.max(...inside.map((p) => p[2]), 1e-6);
      for (const [x, y, d] of inside) {
        // inflate: the rounded profile of build_inflate (thickest where the shape is widest)
        const t = Math.min(d / dmax, 1);
        const z = s.type === "inflate" ? half * Math.sqrt(Math.max(1 - (1 - t) ** 2, 0)) : half;
        out.push(at(x, y, z), at(x, y, -z));
      }
      break;
    }
    case "lathe": {
      const c = v3(s.center);
      const [ax, u, v] = axisFrame(s.axis);
      const prof = (Array.isArray(s.profile) ? s.profile : []) as number[][];
      for (let i = 0; i < prof.length; i++) {
        const [r, h] = [num(prof[i]![0]), num(prof[i]![1])];
        ring(add(c, mulS(ax, h)), u, v, r, 20, out);
        const nx = prof[i + 1];
        if (nx) ring(add(c, mulS(ax, (h + num(nx[1])) / 2)), u, v, (r + num(nx[0])) / 2, 20, out);
      }
      // closed ends
      if (prof.length) for (const p of [prof[0]!, prof[prof.length - 1]!]) out.push(add(c, mulS(ax, num(p[1]))));
      break;
    }
    case "loft": {
      const [ax, u, v] = axisFrame(s.axis === "y" ? "y" : "x");
      const secs = (Array.isArray(s.sections) ? s.sections : []) as { at: number; size: number[]; center: number[] }[];
      for (const sec of secs) {
        const c = add(mulS(ax, num(sec.at)), add(mulS(u, num(sec.center?.[0])), mulS(v, num(sec.center?.[1]))));
        const [w, d] = [num(sec.size?.[0]) / 2, num(sec.size?.[1]) / 2];
        for (let k = 0; k < 20; k++) {
          const t = (k / 20) * Math.PI * 2;
          out.push(add(c, add(mulS(u, Math.cos(t) * w), mulS(v, Math.sin(t) * d))));
        }
      }
      for (const sec of [secs[0], secs[secs.length - 1]]) {
        if (sec) out.push(add(mulS(ax, num(sec.at)), add(mulS(u, num(sec.center?.[0])), mulS(v, num(sec.center?.[1])))));
      }
      break;
    }
  }
  return out.filter((p) => p.every(Number.isFinite));
}

function rotateAbout(p: V3, c: V3, axis: unknown, deg: number): V3 {
  const r = rotationMatrix(axis === "x" ? [deg, 0, 0] : axis === "z" ? [0, 0, deg] : [0, deg, 0]);
  const d = sub(p, c);
  return add(c, [r[0] * d[0] + r[1] * d[1] + r[2] * d[2], r[3] * d[0] + r[4] * d[1] + r[5] * d[2], r[6] * d[0] + r[7] * d[1] + r[8] * d[2]]);
}

/** Surface points of a resolved part in the object's frame: array copies, transform, mirror. */
export function samplePart(c: ConcretePart, t: PartTransform): V3[] {
  let local: V3[] = c.shapes.flatMap(sampleShape);
  const arr = c.array as { mode?: string; count?: number; step?: unknown; axis?: unknown; center?: unknown; angle?: unknown } | null | undefined;
  const count = Math.max(1, Math.round(num(arr?.count, 1)));
  if (arr && count > 1) {
    const copies: V3[] = [];
    for (let k = 0; k < count; k++) {
      if (arr.mode === "radial") {
        const total = num(arr.angle, 360);
        const step = Math.abs(total) >= 359.9 ? total / count : total / Math.max(count - 1, 1);
        const center = v3(arr.center);
        for (const p of local) copies.push(k ? rotateAbout(p, center, arr.axis, step * k) : p);
      } else {
        const st = mulS(v3(arr.step, [0.2, 0, 0]), k);
        for (const p of local) copies.push(add(p, st));
      }
    }
    local = copies;
  }
  const world = local.map((p) => applyTransform(t, p));
  if (c.mirror === "x") return world.concat(world.map(([x, y, z]) => [-x, y, z] as V3));
  if (c.mirror === "z") return world.concat(world.map(([x, y, z]) => [x, y, -z] as V3));
  return world;
}

function boxOf(pts: V3[]): Box | null {
  if (!pts.length) return null;
  const lo: V3 = [Infinity, Infinity, Infinity],
    hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of pts)
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, p[k]!);
      hi[k] = Math.max(hi[k]!, p[k]!);
    }
  return { lo, hi };
}

/** per-axis gap between two boxes (0 where they overlap) */
function gaps(a: Box, b: Box): V3 {
  return [0, 1, 2].map((k) => Math.max(a.lo[k]! - b.hi[k]!, b.lo[k]! - a.hi[k]!, 0)) as V3;
}

const boxSize = (b: Box) => Math.max(b.hi[0] - b.lo[0], b.hi[1] - b.lo[1], b.hi[2] - b.lo[2]);
const boxMin = (b: Box) => Math.min(b.hi[0] - b.lo[0], b.hi[1] - b.lo[1], b.hi[2] - b.lo[2]);

// ------------------------------------------------------------------ shifting numbers

const shiftNum = (v: unknown, d: number) => (isNum(v) ? Math.round((v + d) * 10000) / 10000 : v);
const shift3 = (v: unknown, d: V3) => (Array.isArray(v) ? [shiftNum(v[0], d[0]), shiftNum(v[1], d[1]), shiftNum(v[2], d[2])] : v);

/** whether every coordinate a shift would touch is a plain number */
function shiftable(shapes: unknown[]): boolean {
  const all3 = (v: unknown) => Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every(isNum);
  return shapes.every((raw) => {
    const s = raw as Record<string, unknown>;
    switch (s.type) {
      case "box":
      case "ellipsoid":
      case "torus":
        return all3(s.center);
      case "cylinder":
        return all3(s.start) && all3(s.end);
      case "tube":
        return Array.isArray(s.points) && s.points.length > 0 && s.points.every(all3);
      case "extrude":
      case "inflate":
        return Array.isArray(s.points) && s.points.every((p) => Array.isArray(p) && isNum(p[0]) && isNum(p[1])) && (s.offset === undefined || isNum(s.offset));
      case "lathe":
        return Array.isArray(s.profile) && (s.center === undefined || all3(s.center));
      case "loft":
        return Array.isArray(s.sections) && s.sections.every((x: { at?: unknown; center?: unknown[] }) => isNum(x.at) && (x.center === undefined || (isNum(x.center[0]) && isNum(x.center[1]))));
      default:
        return false;
    }
  });
}

/** One shape moved by d in the plan frame (a new object; the input is left alone). */
export function shiftShape<S>(shape: S, d: V3): S {
  const s = { ...(shape as Record<string, unknown>) };
  switch (s.type) {
    case "box":
    case "ellipsoid":
    case "torus":
      s.center = shift3(s.center, d);
      break;
    case "cylinder":
      s.start = shift3(s.start, d);
      s.end = shift3(s.end, d);
      break;
    case "tube":
      s.points = (s.points as unknown[]).map((p) => shift3(p, d));
      break;
    case "extrude":
    case "inflate": {
      const [u, v, n] = planeFrame(s.plane);
      const du = u[0] * d[0] + u[1] * d[1] + u[2] * d[2];
      const dv = v[0] * d[0] + v[1] * d[1] + v[2] * d[2];
      const dn = Math.abs(n[0]) * d[0] + Math.abs(n[1]) * d[1] + Math.abs(n[2]) * d[2];
      s.points = (s.points as unknown[][]).map((p) => [shiftNum(p[0], du), shiftNum(p[1], dv)]);
      s.offset = shiftNum(s.offset ?? 0, dn);
      break;
    }
    case "lathe":
      s.center = shift3(s.center ?? [0, 0, 0], d);
      break;
    case "loft": {
      const [ax, u, v] = axisFrame(s.axis === "y" ? "y" : "x");
      const dot = (a: V3) => a[0] * d[0] + a[1] * d[1] + a[2] * d[2];
      s.sections = (s.sections as { at: number; size: unknown; center?: number[] }[]).map((x) => ({
        ...x,
        at: shiftNum(x.at, dot(ax)),
        center: [shiftNum(x.center?.[0] ?? 0, dot(u)), shiftNum(x.center?.[1] ?? 0, dot(v))],
      }));
      break;
    }
  }
  return s as S;
}

function shiftRecipe(rc: Recipe, d: V3) {
  if (rc.shapes) rc.shapes = rc.shapes.map((s) => shiftShape(s, d));
  if (rc.array?.mode === "radial" && rc.array.center) rc.array = { ...rc.array, center: shift3(rc.array.center, d) as [number, number, number] };
}

function shiftPart(p: Part, d: V3) {
  p.shapes = p.shapes.map((s) => shiftShape(s, d));
  if (p.cut) p.cut = p.cut.map((s) => shiftShape(s, d));
  if (p.pivot) p.pivot = shift3(p.pivot, d) as Vec3;
  if (p.array?.mode === "radial" && p.array.center) p.array = { ...p.array, center: shift3(p.array.center, d) as Vec3 };
}

/** d with A d = D, A = R * S of a transform (inverse of rotation, then of scale) */
function undoLinear(t: PartTransform | undefined, D: V3): V3 {
  if (!t) return D;
  const r = rotationMatrix(t.rotate);
  // R^T D
  const q: V3 = [r[0] * D[0] + r[3] * D[1] + r[6] * D[2], r[1] * D[0] + r[4] * D[1] + r[7] * D[2], r[2] * D[0] + r[5] * D[1] + r[8] * D[2]];
  return [q[0] / (t.scale[0] || 1), q[1] / (t.scale[1] || 1), q[2] / (t.scale[2] || 1)];
}

// ------------------------------------------------------------------ the pass

export interface TouchOptions {
  /** only groups that hold one of these parts, or hang off one, may move (default: any) */
  focus?: Set<string>;
  log?: (m: string) => void;
}

/** decorations (moved onto the surface by `stick_to_parent`) and things that hover on purpose */
function passive(part: Part): boolean {
  return sticksByName(part) || nameWords(part.name, part.role).some((w) => FLOAT_WORDS.includes(w));
}

/** Whether a part is one the model invented and that may be moved to meet its parent. */
export function inventedFloater(part: Part, rc: Recipe | undefined): boolean {
  if (!rc || rc.make !== "custom" || rc.strokes?.length || !rc.shapes?.length) return false;
  // a fill is made inside its container (server/plan/fill.ts): it is where it belongs
  if (part.follow) return false;
  if (passive(part)) return false;
  return shiftable(rc.shapes) && shiftable(part.shapes);
}

/**
 * Moves invented pieces that hang in the air until they meet their parent.
 * Mutates the moved parts (plan) and their recipes; returns the ids that moved.
 */
export function touchParents(plan: Plan, recipes: Recipe[], strokes: Stroke[], values: Record<string, number>, opts: TouchOptions = {}): string[] {
  const parts = plan.parts;
  if (parts.length < 2) return [];
  const byId = new Map(parts.map((p) => [p.id, p]));
  const rcById = new Map(recipes.map((r) => [r.id, r]));
  const sm = strokeMap(strokes);
  const transforms = planTransforms(plan, values);
  const pts = new Map<string, V3[]>();
  const boxes = new Map<string, Box>();
  for (const p of parts) {
    const t = transforms.get(p.id);
    if (!t) continue;
    const { concrete } = resolvePart(p, values, sm, t);
    if (!concrete.visible) continue;
    const s = samplePart(concrete, t);
    const b = boxOf(s);
    if (!b) continue;
    pts.set(p.id, s);
    boxes.set(p.id, b);
  }
  // a container holding a fill stays put: the fill was shaped from it where it is
  const holders = new Set(parts.filter((p) => p.follow && p.on).map((p) => p.on!));
  const floaters = new Set(parts.filter((p) => boxes.has(p.id) && !holders.has(p.id) && inventedFloater(p, rcById.get(p.id))).map((p) => p.id));
  if (!floaters.size) return [];
  // decorations and things that hover are nothing to lean on
  const anchors = [...boxes.keys()].filter((id) => !floaters.has(id) && !passive(byId.get(id)!));
  if (!anchors.length) return [];

  const scene = boxOf([...boxes.values()].flatMap((b) => [b.lo, b.hi]))!;
  const tol = Math.max(0.006, boxSize(scene) * 0.006);
  const touching = (a: string, b: string) => gaps(boxes.get(a)!, boxes.get(b)!).every((g) => g <= tol);

  // groups of invented pieces that touch each other
  const list = [...floaters];
  const root = new Map(list.map((id) => [id, id]));
  const find = (id: string): string => (root.get(id) === id ? id : find(root.get(id)!));
  for (let i = 0; i < list.length; i++)
    for (let j = i + 1; j < list.length; j++) if (touching(list[i]!, list[j]!)) root.set(find(list[i]!), find(list[j]!));
  const groups = new Map<string, string[]>();
  for (const id of list) groups.set(find(id), [...(groups.get(find(id)) ?? []), id]);

  const moved: string[] = [];
  const settled = new Set(anchors);
  // groups hanging off something already in place go first; a group hanging off another group waits for it
  let pending = [...groups.values()].filter((g) => !g.some((id) => anchors.some((a) => touching(id, a))));
  for (const g of groups.values()) if (!pending.includes(g)) for (const id of g) settled.add(id);
  for (let round = 0; round < 4 && pending.length; round++) {
    const next: string[][] = [];
    for (const group of pending) {
      const inGroup = new Set(group);
      // the parent: where the group's top-most member hangs; else the nearest settled part
      const parents = [...new Set(group.map((id) => byId.get(id)!.on).filter((on): on is string => !!on && !inGroup.has(on) && boxes.has(on)))];
      if (parents.some((p) => !settled.has(p))) {
        next.push(group);
        continue;
      }
      const gBox = boxOf(group.flatMap((id) => [boxes.get(id)!.lo, boxes.get(id)!.hi]))!;
      const gPts = group.flatMap((id) => pts.get(id)!);
      // a group that hangs off nothing is the model's free-standing guess (it may stand apart on
      // purpose, and any move could push it through something else): it stays
      const attached = parents.length > 0;
      if (!attached || (opts.focus && !group.some((id) => opts.focus!.has(id)) && !parents.some((p) => opts.focus!.has(p)))) {
        for (const id of group) settled.add(id);
        continue;
      }
      // the smallest move that makes it touch something in place; its parent is preferred
      // (a brace between table legs goes back to the legs, not across to the one it names)
      const weight = (id: string) => (parents.includes(id) ? 1 : 2);
      const targets = [...settled].filter((id) => boxes.has(id) && !passive(byId.get(id)!)).sort((a, b) => len(gaps(gBox, boxes.get(a)!)) * weight(a) - len(gaps(gBox, boxes.get(b)!)) * weight(b));
      let best: { id: string; D: V3; score: number } | null = null;
      for (const id of targets) {
        if (best && len(gaps(gBox, boxes.get(id)!)) * weight(id) >= best.score) break;
        const D = contactMove(gPts, pts.get(id)!, gBox, boxes.get(id)!, tol);
        const score = len(D) * weight(id);
        if (!best || score < best.score) best = { id, D, score };
      }
      if (!best) continue;
      const target = best.id;
      const tBox = boxes.get(target)!;
      const D = best.D;
      const far = len(D);
      // a part that is meant to be somewhere else entirely stays
      const limit = Math.max(boxSize(tBox), boxSize(gBox)) * 0.9;
      if (far <= tol || far > limit) {
        for (const id of group) settled.add(id);
        continue;
      }
      // a little overlap so the pieces read as joined, not balanced on a point
      const push = Math.min(Math.max(Math.min(...group.map((id) => boxMin(boxes.get(id)!))) * 0.2, 0.004), 0.03);
      const total = add(D, mulS(D, push / far));
      // plan-frame shift per member: what moves it by `total` in the object frame
      const local = new Map<string, V3>();
      const depth = (id: string): number => {
        let k = 0;
        for (let p = byId.get(id)?.on; p && inGroup.has(p) && k < 20; p = byId.get(p)?.on) k++;
        return k;
      };
      const order = [...group].sort((a, b) => depth(a) - depth(b));
      for (const id of order) {
        const on = byId.get(id)!.on;
        const d = on && local.has(on) ? local.get(on)! : undoLinear(on ? transforms.get(on) : undefined, total);
        local.set(id, d);
        shiftPart(byId.get(id)!, d);
        const rc = rcById.get(id);
        if (rc) shiftRecipe(rc, d);
        pts.set(id, pts.get(id)!.map((p) => add(p, total)));
        const b = boxes.get(id)!;
        boxes.set(id, { lo: add(b.lo, total), hi: add(b.hi, total) });
        moved.push(id);
      }
      opts.log?.(`${group.join("+")} -> ${target} by [${total.map((x) => x.toFixed(3)).join(", ")}]`);
      for (const id of group) settled.add(id);
    }
    if (next.length === pending.length) break;
    pending = next;
  }
  return moved;
}

/**
 * The move that brings `a` (points) into contact with `b`. When the two boxes are apart
 * along one axis only, the move is straight along it (a neck rises to the heart's tip); else
 * along the line between the closest pair of points.
 */
function contactMove(a: V3[], b: V3[], aBox: Box, bBox: Box, tol: number): V3 {
  const g = gaps(aBox, bBox);
  const apart = [0, 1, 2].filter((k) => g[k]! > tol);
  if (apart.length === 1) {
    const k = apart[0]!;
    const dir = aBox.hi[k]! < bBox.lo[k]! ? 1 : -1;
    const [i, j] = [0, 1, 2].filter((x) => x !== k) as [number, number];
    // how near (across the axis) two points must be to count as facing each other
    const reach = Math.max(boxSize(bBox) / 24, boxSize(aBox) / 24, tol * 2);
    let best = Infinity;
    for (const p of a)
      for (const q of b) {
        if (Math.abs(p[i]! - q[i]!) > reach || Math.abs(p[j]! - q[j]!) > reach) continue;
        const travel = (q[k]! - p[k]!) * dir;
        if (travel >= 0 && travel < best) best = travel;
      }
    if (Number.isFinite(best)) {
      const D: V3 = [0, 0, 0];
      D[k] = best * dir;
      return D;
    }
  }
  let best = Infinity;
  let D: V3 = [0, 0, 0];
  for (const p of a)
    for (const q of b) {
      const dx = q[0] - p[0],
        dy = q[1] - p[1],
        dz = q[2] - p[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < best) {
        best = d2;
        D = [dx, dy, dz];
      }
    }
  return D;
}
