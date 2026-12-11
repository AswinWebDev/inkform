/**
 * "Real" rebuild of one part, the geometry side (no model calls here).
 *
 * The model describes how the real thing is made (server/llm/real.ts): its real
 * size, whether it lies flat or stands, where it sits, and a few components in
 * fractions of the part's own box ("keys: a 14 x 5 grid on the top"). This file
 * validates that description, works out where the part's real box goes in the
 * scene (the drawn width, real proportions, on the ground in front of the
 * monitor, ...) and turns the components into custom recipes made of fixed
 * primitives. Nothing the model writes is executed; every number is clamped.
 */
import { outlinePoints } from "../../shared/outlines.ts";
import { FINISHES, type ConcretePart, type Finish } from "../../shared/plan.ts";
import type { Recipe } from "../../shared/recipe.ts";
import { applyTransform, type V3 } from "../../shared/transform.ts";
import { slug } from "./normalize.ts";

export const REAL_SHAPES = ["box", "cylinder", "ball", "cone", "torus", "heart", "star"] as const;
export type RealShape = (typeof REAL_SHAPES)[number];
export const REAL_PLACES = ["as_drawn", "ground", "ground_in_front", "ground_behind"] as const;
export type RealPlace = (typeof REAL_PLACES)[number];

export interface RealComponent {
  name: string;
  shape: RealShape;
  axis: "x" | "y" | "z";
  /** centre, in fractions of the part's box: x 0 left..1 right, y 0 bottom..1 top, z 0 back..1 front */
  at: V3;
  /** size in fractions of the part's box */
  size: V3;
  /** box / cylinder edge rounding, as a fraction of the smallest side */
  round: number;
  /** cone: 1 = pointed, 0 = a cylinder */
  taper: number;
  /** repeated copies (keys, buttons, windows), spread over `span` of the box around `at` */
  grid?: { count: [number, number, number]; span: V3 };
  color: string;
  finish: Finish;
}

export interface RealSpec {
  what: string;
  reference: string;
  /** real size in cm along the drawing's x (left-right as drawn), y (up) and z (toward the viewer) */
  size: V3;
  /** flat: lies on a surface, its drawn height is foreshortened; upright: the drawn height is real */
  pose: "flat" | "upright";
  place: RealPlace;
  /** other parts that are pieces of this same real thing (keys drawn on a keyboard) */
  replaces: string[];
  components: RealComponent[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown, f: number, lo: number, hi: number) => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : f;
};
const vec = (v: unknown, f: V3, lo: number, hi: number): V3 =>
  Array.isArray(v) && v.length >= 3 ? [num(v[0], f[0], lo, hi), num(v[1], f[1], lo, hi), num(v[2], f[2], lo, hi)] : f;
const r4 = (v: number) => Math.round(v * 10000) / 10000;

const MAX_COMPONENTS = 10;
/** copies per grid: one axis becomes a linear array (<= 24), the others extra shapes (<= 10) */
const MAX_ARRAY = 24;
const MAX_SHAPES = 10;

/** Reads the model's description of the real thing; anything unusable is dropped or defaulted. */
export function parseRealSpec(raw: unknown, knownParts: Set<string>): RealSpec | null {
  if (!isObj(raw)) return null;
  const comps: RealComponent[] = [];
  for (const c of Array.isArray(raw.components) ? raw.components.slice(0, MAX_COMPONENTS) : []) {
    if (!isObj(c)) continue;
    const shape = (REAL_SHAPES as readonly string[]).includes(String(c.shape)) ? (c.shape as RealShape) : "box";
    const axis = c.axis === "x" || c.axis === "z" ? c.axis : "y";
    let grid: RealComponent["grid"];
    if (isObj(c.grid)) {
      const count = vec(c.grid.count, [1, 1, 1], 1, 60).map((n) => Math.round(n)) as [number, number, number];
      if (count.some((n) => n > 1)) grid = { count, span: vec(c.grid.span, [0, 0, 0], 0, 1) };
    }
    const color = typeof c.color === "string" && /^#[0-9a-fA-F]{6}$/.test(c.color) ? c.color.toLowerCase() : "#c9ccd1";
    const finish = (FINISHES as readonly string[]).includes(String(c.finish)) ? (c.finish as Finish) : "satin";
    comps.push({
      name: String(c.name ?? shape).slice(0, 40) || shape,
      shape,
      axis,
      at: vec(c.at, [0.5, 0.5, 0.5], -0.25, 1.25),
      size: vec(c.size, [1, 1, 1], 0.005, 1.5),
      round: num(c.round, 0.1, 0, 0.5),
      taper: num(c.taper, 1, 0, 1),
      grid,
      color,
      finish,
    });
  }
  if (!comps.length) return null;
  makeRoom(comps);
  const size = vec(raw.size, [1, 1, 1], 0.1, 100000);
  return {
    what: String(raw.what ?? "").slice(0, 60),
    reference: String(raw.reference ?? "").slice(0, 600),
    size,
    pose: raw.pose === "flat" ? "flat" : "upright",
    place: (REAL_PLACES as readonly string[]).includes(String(raw.place)) ? (raw.place as RealPlace) : "as_drawn",
    replaces: (Array.isArray(raw.replaces) ? raw.replaces.map(String) : []).filter((id) => knownParts.has(id)).slice(0, 12),
    components: comps,
  };
}

/** extent of a component along one axis, in box fractions (a grid's copies included) */
function extent(c: RealComponent, a: number): [number, number] {
  const n = c.grid?.count[a] ?? 1;
  const span = n > 1 ? c.grid!.span[a]! : 0;
  const s = span > 0 ? Math.min(c.size[a]!, (0.86 * span) / (n - 1)) : c.size[a]!;
  return [c.at[a]! - span / 2 - s / 2, c.at[a]! + span / 2 + s / 2];
}

/**
 * Copies never run through another piece of the same thing: when a piece sits over
 * one end of a grid (a keyboard's spacebar over the front row of keys), the grid is
 * squeezed back along that axis so the piece gets its own row. A piece that covers the
 * grid's middle on every axis (the case under the keys) is left alone, and a grid is
 * never squeezed below half its size.
 */
export function makeRoom(comps: RealComponent[]): void {
  for (const g of comps) {
    if (!g.grid) continue;
    for (const s of comps) {
      if (s === g) continue;
      const overlap = [0, 1, 2].every((a) => {
        const [g0, g1] = extent(g, a);
        const [s0, s1] = extent(s, a);
        return Math.min(g1, s1) - Math.max(g0, s0) > 1e-3;
      });
      if (!overlap) continue;
      let best: { a: number; k: number; hiEnd: boolean } | null = null;
      for (let a = 0; a < 3; a++) {
        const n = g.grid.count[a]!;
        if (n < 2 || g.grid.span[a]! <= 0) continue;
        const [g0, g1] = extent(g, a);
        const [s0, s1] = extent(s, a);
        if (s0 <= g.at[a]! && g.at[a]! <= s1) continue;
        const hiEnd = (s0 + s1) / 2 > g.at[a]!;
        const pitch = g.grid.span[a]! / (n - 1);
        const gap = Math.max(pitch - Math.min(g.size[a]!, 0.86 * pitch), 0.005);
        const k = (hiEnd ? s0 - gap - g0 : g1 - s1 - gap) / (g1 - g0);
        if (k >= 0.5 && k < 1 && (!best || k > best.k)) best = { a, k, hiEnd };
      }
      if (!best) continue;
      const { a, k, hiEnd } = best;
      const anchor = hiEnd ? extent(g, a)[0] : extent(g, a)[1];
      g.at[a] = anchor + (g.at[a]! - anchor) * k;
      g.grid.span[a] = g.grid.span[a]! * k;
      g.size[a] = g.size[a]! * k;
    }
  }
}

// ------------------------------------------------------------------ boxes

export interface Box3 {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
}

const emptyBox = (): Box3 => ({ x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity });
const addPt = (b: Box3, [x, y, z]: number[]) => {
  b.x0 = Math.min(b.x0, x!);
  b.x1 = Math.max(b.x1, x!);
  b.y0 = Math.min(b.y0, y!);
  b.y1 = Math.max(b.y1, y!);
  b.z0 = Math.min(b.z0, z!);
  b.z1 = Math.max(b.z1, z!);
};
export const isBox = (b: Box3) => Number.isFinite(b.x0) && b.x1 >= b.x0;
export function unionBox(a: Box3, b: Box3): Box3 {
  if (!isBox(a)) return { ...b };
  if (!isBox(b)) return { ...a };
  return { x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1), z0: Math.min(a.z0, b.z0), z1: Math.max(a.z1, b.z1) };
}

type Rec = Record<string, unknown>;
const n3 = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number) : [0, 0, 0]);

/** Bounding box of one resolved shape, in the part's own coordinates. */
function shapeBox(s: Rec): Box3 {
  const b = emptyBox();
  const around = (c: number[], r: number[]) => {
    addPt(b, [c[0]! - r[0]!, c[1]! - r[1]!, c[2]! - r[2]!]);
    addPt(b, [c[0]! + r[0]!, c[1]! + r[1]!, c[2]! + r[2]!]);
  };
  switch (s.type) {
    case "box": {
      const size = n3(s.size);
      around(n3(s.center), [size[0]! / 2, size[1]! / 2, size[2]! / 2]);
      break;
    }
    case "ellipsoid":
      around(n3(s.center), n3(s.radii));
      break;
    case "cylinder": {
      const r = Math.max(Number(s.radius) || 0, Number(s.radiusEnd) || 0);
      around(n3(s.start), [r, r, r]);
      around(n3(s.end), [r, r, r]);
      break;
    }
    case "torus": {
      const r = (Number(s.radius) || 0) + (Number(s.thickness) || 0);
      around(n3(s.center), [r, r, r]);
      break;
    }
    case "extrude":
    case "inflate": {
      const off = Number(s.offset) || 0;
      const half = (Number(s.depth) || 0) / 2;
      const plane = s.plane ?? "XY";
      for (const p of (s.points as number[][]) ?? []) {
        if (plane === "XZ") addPt(b, [p[0]!, off - half, p[1]!]), addPt(b, [p[0]!, off + half, p[1]!]);
        else if (plane === "ZY") addPt(b, [off - half, p[1]!, p[0]!]), addPt(b, [off + half, p[1]!, p[0]!]);
        else addPt(b, [p[0]!, p[1]!, off - half]), addPt(b, [p[0]!, p[1]!, off + half]);
      }
      break;
    }
    case "lathe": {
      const c = n3(s.center);
      const prof = (s.profile as number[][]) ?? [];
      const rMax = Math.max(0, ...prof.map((p) => p[0]!));
      for (const p of prof) {
        if (s.axis === "x") around([c[0]! + p[1]!, c[1]!, c[2]!], [0, rMax, rMax]);
        else if (s.axis === "z") around([c[0]!, c[1]!, c[2]! + p[1]!], [rMax, rMax, 0]);
        else around([c[0]!, c[1]! + p[1]!, c[2]!], [rMax, 0, rMax]);
      }
      break;
    }
    case "loft": {
      for (const sec of (s.sections as Rec[]) ?? []) {
        const at = Number(sec.at) || 0;
        const size = n3(sec.size);
        const c = n3(sec.center);
        if (s.axis === "y") around([c[0]!, at, c[1]!], [size[0]! / 2, 0, size[1]! / 2]);
        else if (s.axis === "z") around([c[0]!, c[1]!, at], [size[0]! / 2, size[1]! / 2, 0]);
        else around([at, c[0]!, c[1]!], [0, size[0]! / 2, size[1]! / 2]);
      }
      break;
    }
    case "tube": {
      const r = Math.max(Number(s.radius) || 0, Number(s.radiusEnd) || 0);
      for (const p of (s.points as number[][]) ?? []) around(p, [r, r, r]);
      break;
    }
  }
  return b;
}

/** World-space bounding box of a resolved part: shapes, array copies, transform and mirror. */
export function partWorldBox(c: ConcretePart): Box3 {
  let local = emptyBox();
  for (const s of c.shapes) local = unionBox(local, shapeBox(s));
  if (!isBox(local)) return local;
  const arr = c.array as { mode?: string; count?: number; step?: number[] } | null | undefined;
  if (arr && arr.mode === "linear" && (arr.count ?? 1) > 1) {
    const k = (arr.count ?? 1) - 1;
    const st = n3(arr.step);
    local = unionBox(local, { x0: local.x0 + st[0]! * k, x1: local.x1 + st[0]! * k, y0: local.y0 + st[1]! * k, y1: local.y1 + st[1]! * k, z0: local.z0 + st[2]! * k, z1: local.z1 + st[2]! * k });
  }
  const t = { pivot: (c.pivot ?? [0, 0, 0]) as V3, move: (c.move ?? [0, 0, 0]) as V3, rotate: (c.rotate ?? [0, 0, 0]) as V3, scale: (c.scale ?? [1, 1, 1]) as V3 };
  const world = emptyBox();
  for (const x of [local.x0, local.x1]) for (const y of [local.y0, local.y1]) for (const z of [local.z0, local.z1]) addPt(world, applyTransform(t, [x, y, z]));
  if (c.mirror === "z") addPt(world, [world.x0, world.y0, -world.z1]), addPt(world, [world.x1, world.y1, -world.z0]);
  if (c.mirror === "x") addPt(world, [-world.x1, world.y0, world.z0]), addPt(world, [-world.x0, world.y1, world.z1]);
  return world;
}

// ------------------------------------------------------------------ placement

export interface RealPlacement {
  /** the part (with the parts it replaces) as it is built now */
  current: Box3;
  /** every other part of the object */
  others: Box3[];
}

/**
 * Where the real thing's box goes: as wide as drawn, as tall as drawn when it
 * stands (its real height when it lies flat), as deep as the real thing in
 * proportion; on the ground the rest stands on, in front of / behind it when
 * the reference says so.
 */
export function realBox(spec: RealSpec, at: RealPlacement): Box3 {
  const cur = at.current;
  const W = Math.max(cur.x1 - cur.x0, 0.02);
  const k = W / Math.max(spec.size[0], 0.1); // drawing units per cm
  const drawnH = Math.max(cur.y1 - cur.y0, 0.01);
  const H = spec.pose === "flat" ? Math.min(Math.max(spec.size[1] * k, 0.004), W * 3) : drawnH;
  const D = Math.min(Math.max(spec.size[2] * k, 0.004), W * 6);
  const others = at.others.filter(isBox);
  const ground = others.length ? Math.min(...others.map((b) => b.y0)) : cur.y0;
  const y0 = spec.place === "as_drawn" ? cur.y0 : ground;
  // neighbours in front of / behind which it sits: the ones it overlaps left-right, else all
  const overlapping = others.filter((b) => b.x1 > cur.x0 && b.x0 < cur.x1);
  const near = overlapping.length ? overlapping : others;
  const gap = 0.03 * W;
  let zc = (cur.z0 + cur.z1) / 2;
  if (!Number.isFinite(zc)) zc = 0;
  if (spec.place === "ground_in_front" && near.length) zc = Math.max(...near.map((b) => b.z1)) + D / 2 + gap;
  if (spec.place === "ground_behind" && near.length) zc = Math.min(...near.map((b) => b.z0)) - D / 2 - gap;
  return { x0: cur.x0, x1: cur.x0 + W, y0, y1: y0 + H, z0: zc - D / 2, z1: zc + D / 2 };
}

// ------------------------------------------------------------------ components -> recipes

export interface RealBase {
  id: string;
  name: string;
  role?: string;
  on?: string;
  strokes: string[];
}

/**
 * One custom recipe per component, made of fixed primitives in the real box.
 * The biggest component keeps the part's id (so attached parts stay attached);
 * the others are attached to it. A grid becomes a linear array along its longest
 * axis and extra shapes along the others.
 */
export function realRecipes(spec: RealSpec, box: Box3, base: RealBase, taken: Set<string>): Recipe[] {
  const dims: V3 = [box.x1 - box.x0, box.y1 - box.y0, box.z1 - box.z0];
  const vol = (c: RealComponent) => c.size[0] * c.size[1] * c.size[2] * (c.grid ? c.grid.count[0] * c.grid.count[1] * c.grid.count[2] * 0.3 : 1);
  const order = spec.components.map((c, i) => ({ c, i })).sort((a, b) => vol(b.c) - vol(a.c) || a.i - b.i);
  const used = new Set(taken);
  return order.map(({ c }, k) => {
    let id = base.id;
    if (k > 0) {
      const stem = `${base.id}_${slug(c.name, "piece")}`;
      id = stem;
      let n = 2;
      while (used.has(id)) id = `${stem}_${n++}`;
    }
    used.add(id);
    const { shapes, array } = componentShapes(c, box, dims);
    return {
      id,
      name: k === 0 ? base.name : c.name,
      role: k === 0 ? base.role : `${c.name.toLowerCase()} of the ${base.name.toLowerCase()}`,
      strokes: k === 0 ? base.strokes : [],
      make: "custom",
      mirror: null,
      on: k === 0 ? base.on : base.id,
      color: c.color,
      finish: c.finish,
      shapes,
      array,
    } satisfies Recipe;
  });
}

function componentShapes(c: RealComponent, box: Box3, dims: V3): { shapes: NonNullable<Recipe["shapes"]>; array: Recipe["array"] } {
  const centre: V3 = [box.x0 + c.at[0] * dims[0], box.y0 + c.at[1] * dims[1], box.z0 + c.at[2] * dims[2]];
  const size: V3 = [Math.max(c.size[0] * dims[0], 0.003), Math.max(c.size[1] * dims[1], 0.003), Math.max(c.size[2] * dims[2], 0.003)];
  let counts: [number, number, number] = c.grid ? [...c.grid.count] : [1, 1, 1];
  const span: V3 = c.grid ? [c.grid.span[0] * dims[0], c.grid.span[1] * dims[1], c.grid.span[2] * dims[2]] : [0, 0, 0];
  // the longest run becomes the array; the rest are shapes (bounded)
  const arrAxis = counts.indexOf(Math.max(...counts));
  counts[arrAxis] = Math.min(counts[arrAxis]!, MAX_ARRAY);
  const others = [0, 1, 2].filter((a) => a !== arrAxis);
  while (counts[others[0]!]! * counts[others[1]!]! > MAX_SHAPES) {
    const big = counts[others[0]!]! >= counts[others[1]!]! ? others[0]! : others[1]!;
    counts[big] = counts[big]! - 1;
  }
  counts = counts.map((n) => Math.max(1, n)) as [number, number, number];
  // one copy is never bigger than the spacing between copies (keys stay separate keys)
  for (let a = 0; a < 3; a++) {
    if (counts[a]! < 2) continue;
    const pitch = span[a]! / (counts[a]! - 1);
    if (pitch > 0) size[a] = Math.min(size[a]!, 0.86 * pitch);
    else counts[a] = 1;
  }
  const offset = (axis: number, i: number) => (counts[axis]! > 1 ? (i / (counts[axis]! - 1) - 0.5) * span[axis]! : 0);
  const shapes: NonNullable<Recipe["shapes"]> = [];
  const idx: [number, number, number] = [0, 0, 0];
  for (let a = 0; a < counts[others[0]!]!; a++) {
    for (let b = 0; b < counts[others[1]!]!; b++) {
      idx[others[0]!] = a;
      idx[others[1]!] = b;
      idx[arrAxis] = 0;
      const p: V3 = [centre[0] + offset(0, idx[0]), centre[1] + offset(1, idx[1]), centre[2] + offset(2, idx[2])];
      shapes.push(primitive(c, p, size));
    }
  }
  let array: Recipe["array"] = null;
  if (counts[arrAxis]! > 1) {
    // the shapes above are the first copy along the array axis (at -span / 2); the array adds the rest
    const step: [number, number, number] = [0, 0, 0];
    step[arrAxis] = r4(span[arrAxis]! / (counts[arrAxis]! - 1));
    array = { mode: "linear", count: counts[arrAxis]!, step };
  }
  return { shapes, array };
}

function primitive(c: RealComponent, p: V3, size: V3): NonNullable<Recipe["shapes"]>[number] {
  const ax = c.axis === "x" ? 0 : c.axis === "z" ? 2 : 1;
  const across = [0, 1, 2].filter((a) => a !== ax).map((a) => size[a]!);
  const minSide = Math.min(...size);
  const v = (q: number[]) => q.map(r4) as [number, number, number];
  switch (c.shape) {
    case "ball":
      return { type: "ellipsoid", center: v(p), radii: v([size[0] / 2, size[1] / 2, size[2] / 2]) };
    case "cylinder":
    case "cone": {
      const r = Math.min(...across) / 2;
      const a = [...p],
        b = [...p];
      a[ax] = a[ax]! - size[ax]! / 2;
      b[ax] = b[ax]! + size[ax]! / 2;
      const end = c.shape === "cone" ? r * (1 - c.taper) : r;
      return { type: "cylinder", start: v(a), end: v(b), radius: r4(r), radiusEnd: r4(end), round: r4(c.shape === "cone" ? 0 : c.round * minSide) };
    }
    case "heart":
    case "star": {
      // a puffy outline facing the viewer (XY), as thick as its depth
      return { type: "inflate", plane: "XY", points: outlinePoints(c.shape, [r4(p[0]), r4(p[1])], [size[0], size[1]]), depth: r4(size[2]), offset: r4(p[2]), smooth: true };
    }
    case "torus": {
      const thick = Math.max(size[ax]! / 2, 0.002);
      return { type: "torus", center: v(p), axis: c.axis, radius: r4(Math.max(Math.min(...across) / 2 - thick, 0.004)), thickness: r4(thick) };
    }
    default:
      return { type: "box", center: v(p), size: v(size), round: r4(c.round * minSide) };
  }
}
