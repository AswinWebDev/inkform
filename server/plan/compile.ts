/**
 * Recipes (what each stroke is, how to build it)  ->  Plan (exact shapes,
 * pivots and parameters wired into transforms or geometry).
 *
 * Geometry comes from the person's own strokes, so silhouettes, counts and
 * proportions survive by construction. Before anything is built the strokes are
 * cleaned up (shared/cleanup.ts: straight lines, exact circles and boxes, smooth
 * curves) unless the object is set to "Hand-drawn"; repeated parts are then laid
 * out together (server/plan/layout.ts: equal legs on one floor line, legs at the
 * corners in depth). Every recipe gets controls that are guaranteed to work,
 * because they are wired here rather than by the model.
 */
import { CONTROL_DEFAULT_LABELS, MAKES, RECIPE_CONTROLS, type Make, type Recipe, type RecipeFit } from "../../shared/recipe.ts";
import type { Ambiguity, ArraySpec, Feature, Num, Param, Part, Plan, Shape, Stroke, Vec3 } from "../../shared/plan.ts";
import { chainStrokes, envelope, strokeLength, uniformTaper, type Pt } from "../../shared/geometry.ts";
import { cleanOutline, cleanStroke, closeNearLoop } from "../../shared/cleanup.ts";
import { normalizePart, normalizePlan, slug, softenShapes } from "./normalize.ts";
import { layoutRecipes, splitBundles } from "./layout.ts";
import { defaultValues, resolveShapes } from "./resolve.ts";
import { fitFigure, isFigure } from "./figure.ts";
import { touchParents } from "./touch.ts";
import { findVessel, fitFill, hollowCut, isFillRecipe, modelExtent, vesselOf, vesselShapeIndex, VESSEL_WALL, type FittedFill, type Vessel } from "./fill.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fin = (v: unknown, f: number, lo = -1e9, hi = 1e9) => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : f;
};
const r3 = (v: number) => Math.round(v * 1000) / 1000;

export interface BBox {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
}

export function bboxOf(points: Pt[]): BBox {
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  for (const [x, y] of points) {
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  if (!Number.isFinite(x0)) return { x0: -0.1, x1: 0.1, y0: -0.1, y1: 0.1, cx: 0, cy: 0, w: 0.2, h: 0.2 };
  return { x0, x1, y0, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 };
}

/** Front-surface depth of a built part at a drawing point, or null outside it. */
type SurfaceFn = (x: number, y: number) => number | null;

export interface CompileContext extends Map<string, BBox> {
  surfaces?: Map<string, SurfaceFn>;
  /** parts that can hold a fill (cups, bowls, pots), for fills compiled after them */
  vessels?: Map<string, Vessel>;
  view?: string;
  /** build from cleaned-up strokes (default) or the exact hand-drawn ones */
  clean?: boolean;
}

// ------------------------------------------------------------------ part geometry

/** Makes whose strokes form closed outlines (several touching strokes make one outline). */
const OUTLINE_MAKES = new Set<Make>(["flat", "fold", "puff"]);

export interface PartGeometry {
  /** the part's strokes grouped into outlines (flat / fold / puff) or one group per stroke */
  groups: { strokes: string[]; paths: Pt[][] }[];
  /** the paths differ from the drawn strokes (cleaned or fitted), so shapes must carry them */
  derived: boolean;
  /** the paths were cleaned up (curves are already smooth, corners already exact) */
  cleaned: boolean;
}

const r4 = (v: number) => Math.round(v * 10000) / 10000;

/** Applies a layout fit: scale about the centre of the geometry's bounding box, then move. */
export function applyFit(paths: Pt[][], fit: RecipeFit | undefined): Pt[][] {
  if (!fit) return paths;
  const sx = fit.sx ?? 1,
    sy = fit.sy ?? 1,
    dx = fit.dx ?? 0,
    dy = fit.dy ?? 0;
  if (sx === 1 && sy === 1 && dx === 0 && dy === 0) return paths;
  const bb = bboxOf(paths.flat());
  return paths.map((p) => p.map(([x, y]) => [bb.cx + (x - bb.cx) * sx + dx, bb.cy + (y - bb.cy) * sy + dy] as Pt));
}

/**
 * The 2D geometry a part is built from: its strokes, cleaned up when `clean`
 * (the person's originals are never modified), then moved / stretched by the
 * part's layout fit.
 */
export function partGeometry(rc: Recipe, strokes: Map<string, Pt[]>, clean: boolean, withFit = true): PartGeometry {
  const ids = rc.strokes.filter((id) => (strokes.get(id)?.length ?? 0) > 0);
  const outline = OUTLINE_MAKES.has(rc.make);
  let groups: PartGeometry["groups"] = outline
    ? outlineGroups(ids, strokes).map((g) => ({ strokes: g, paths: g.map((id) => strokes.get(id)!) }))
    : ids.map((id) => ({ strokes: [id], paths: [strokes.get(id)!] }));
  if (clean) {
    groups = groups.map((g) => {
      if (outline) {
        const r = cleanOutline(g.paths, { symmetry: true });
        // a degenerate outline (a line, a dot) is still closed and trimmed for the resolver
        return { strokes: g.strokes, paths: [r.points.length >= 3 ? r.points : closeNearLoop(chainStrokes(g.paths), true).points] };
      }
      return {
        strokes: g.strokes,
        paths: g.paths.map((p) => {
          const r = cleanStroke(p, { symmetry: false });
          if (r.points.length < 2) return p;
          // close loops explicitly so silhouettes and tubes include the closing side
          return r.closed ? [...r.points, r.points[0]!] : r.points;
        }),
      };
    });
  }
  const fitted = withFit && rc.fit && !isIdentityFit(rc.fit);
  if (fitted) {
    const moved = applyFit(
      groups.flatMap((g) => g.paths),
      rc.fit,
    );
    let k = 0;
    groups = groups.map((g) => ({ strokes: g.strokes, paths: g.paths.map(() => moved[k++]!) }));
  }
  return { groups, derived: clean || !!fitted, cleaned: clean };
}

function isIdentityFit(f: RecipeFit): boolean {
  return (f.sx ?? 1) === 1 && (f.sy ?? 1) === 1 && (f.dx ?? 0) === 0 && (f.dy ?? 0) === 0;
}

const roundPaths = (paths: Pt[][]): [number, number][][] => paths.map((p) => p.map(([x, y]) => [r4(x), r4(y)] as [number, number]));

function interpRow(rows: [number, number, number][], pos: number): [number, number] | null {
  if (!rows.length) return null;
  if (pos < rows[0]![0] - 0.02 || pos > rows[rows.length - 1]![0] + 0.02) return null;
  let best = rows[0]!;
  for (const r of rows) if (Math.abs(r[0] - pos) < Math.abs(best[0] - pos)) best = r;
  return [best[1], best[2]];
}

/** Builds the front-surface function for parts that other details can sit on. */
function surfaceFor(rc: Recipe, paths: Pt[][], bb: BBox): SurfaceFn | null {
  const z0 = rc.z ?? 0;
  const inBox = (x: number, y: number) => x >= bb.x0 - 0.01 && x <= bb.x1 + 0.01 && y >= bb.y0 - 0.01 && y <= bb.y1 + 0.01;
  switch (rc.make) {
    case "body": {
      const axis = rc.axis ?? (bb.w >= bb.h ? "x" : "y");
      const rows = envelope(paths, axis, 24);
      const k = rc.depth ?? 0.85;
      if (rc.section === "round" && rows.length) {
        // a uniform-width rounded box (the loft's superellipse section, exponent 2 / 0.45)
        const widest = Math.max(...rows.map(([, lo, hi]) => hi - lo), 0.005);
        const n = 2 / 0.45;
        return (x, y) => {
          const along = axis === "x" ? x : y;
          const across = axis === "x" ? y : x;
          if (along < rows[0]![0] - 0.02 || along > rows[rows.length - 1]![0] + 0.02) return null;
          let i = 0;
          rows.forEach((r, j) => Math.abs(r[0] - along) < Math.abs(rows[i]![0] - along) && (i = j));
          const [, lo, hi] = rows[i]!;
          const c = (lo + hi) / 2,
            hh = (hi - lo) / 2;
          if (hh <= 0 || Math.abs(across - c) > hh) return null;
          const half = Math.max(widest * k * uniformTaper(i, rows.length), (hi - lo) * 0.6) / 2;
          return z0 + half * Math.pow(Math.max(0, 1 - Math.abs((across - c) / hh) ** n), 1 / n);
        };
      }
      return (x, y) => {
        const along = axis === "x" ? x : y;
        const across = axis === "x" ? y : x;
        const r = interpRow(rows, along);
        if (!r) return null;
        const c = (r[0] + r[1]) / 2;
        const hh = (r[1] - r[0]) / 2;
        if (hh <= 0 || Math.abs(across - c) > hh) return null;
        return z0 + hh * k * Math.sqrt(Math.max(0, 1 - ((across - c) / hh) ** 2));
      };
    }
    case "round": {
      if ((rc.axis ?? "y") !== "y") return null;
      const rows = envelope(paths, "y", 32);
      const mid = bb.cx;
      return (x, y) => {
        const r = interpRow(rows, y);
        if (!r) return null;
        const twoSided = r[0] < mid - 0.02 && r[1] > mid + 0.02;
        const rad = twoSided ? (r[1] - r[0]) / 2 : Math.max(Math.abs(r[1] - mid), Math.abs(r[0] - mid));
        const dx = x - mid;
        if (Math.abs(dx) > rad) return null;
        return z0 + Math.sqrt(rad * rad - dx * dx);
      };
    }
    case "ball": {
      const rx = bb.w / 2,
        ry = bb.h / 2;
      const rz = Math.max(((rc.depth ?? 1) * Math.min(bb.w, bb.h)) / 2, 0.01);
      return (x, y) => {
        const q = 1 - ((x - bb.cx) / rx) ** 2 - ((y - bb.cy) / ry) ** 2;
        return q < 0 ? null : z0 + rz * Math.sqrt(q);
      };
    }
    case "puff": {
      const g = Math.max(Math.sqrt(bb.w * bb.h), 0.04);
      const half = Math.min(Math.max(rc.depth ?? g * 0.62, g * 0.35), g * 1.25) / 2;
      return (x, y) => {
        const q = 1 - ((x - bb.cx) / (bb.w / 2)) ** 2 - ((y - bb.cy) / (bb.h / 2)) ** 2;
        return q < 0 ? null : z0 + half * Math.sqrt(q);
      };
    }
    case "box": {
      const d = rc.depth ?? Math.min(bb.w, bb.h);
      return (x, y) => (inBox(x, y) ? z0 + d / 2 : null);
    }
    case "flat": {
      const t = rc.thickness ?? 0.04;
      return (x, y) => (inBox(x, y) ? z0 + t / 2 : null);
    }
    case "disc": {
      const r = Math.max((bb.w + bb.h) / 4, 0.02);
      const t = rc.thickness ?? Math.max(r * 0.35, 0.02);
      return (x, y) => (Math.hypot(x - bb.cx, y - bb.cy) <= r ? z0 + t / 2 : null);
    }
    default:
      return null;
  }
}

/**
 * Details drawn on top of a body (windows, doors, eyes, portholes, buttons) are
 * placed on that body's surface when the model gave no depth, and mirrored to
 * the far side in side views.
 */
function placeOnSurface(rc: Recipe, bb: BBox, ctx: CompileContext) {
  if (!["flat", "disc", "ball", "puff"].includes(rc.make)) return;
  // A small, thin detail the model placed on the front of its host itself (a door at z 0.4)
  // still has to sit on the host's real surface: the host is often deeper or shallower than
  // the model guessed, and the detail would be buried or float. z = 0 (in the middle plane,
  // like a fin or a wing) and back-side details are left alone.
  const given = rc.z !== undefined;
  const thin = rc.make === "ball" || (rc.thickness ?? 0.02) <= 0.1;
  if (given && !(rc.z! >= 0.02 && rc.make !== "puff" && thin)) return;
  const surfaces = ctx.surfaces;
  if (!surfaces?.size) return;
  const candidates: { id: string; z: number; area: number }[] = [];
  for (const [id, fn] of surfaces) {
    if (id === rc.id || (given && rc.on && id !== rc.on)) continue;
    const host = ctx.get(id);
    if (!host) continue;
    // the detail must lie mostly inside the host's drawn outline
    if (bb.w * bb.h > host.w * host.h * (given ? (rc.make === "ball" ? 0.08 : 0.35) : 0.6)) continue;
    const z = fn(bb.cx, bb.cy);
    if (z === null || z < 0.015) continue;
    candidates.push({ id, z, area: host.w * host.h });
  }
  if (!candidates.length) return;
  const preferred = candidates.find((c) => c.id === rc.on) ?? candidates.sort((a, b) => a.area - b.area)[0]!;
  const lift =
    rc.make === "flat"
      ? (rc.thickness ?? 0.02) / 2
      : rc.make === "disc"
        ? (rc.thickness ?? Math.max(((bb.w + bb.h) / 4) * 0.35, 0.02)) / 2
        : rc.make === "ball"
          ? -Math.min(bb.w, bb.h) * 0.15
          : 0;
  const z = Math.round((preferred.z + lift) * 1000) / 1000;
  if (given && Math.abs(z - rc.z!) < 0.02) return;
  rc.z = z;
  if (rc.make === "flat" && rc.thickness === undefined) rc.thickness = 0.02;
  if (!rc.on) rc.on = preferred.id;
  if (!given && rc.mirror === null && (ctx.view === "side" || ctx.view === "three_quarter")) rc.mirror = "z";
}

/** Groups strokes whose endpoints touch, so each group forms one outline. */
export function outlineGroups(ids: string[], strokes: Map<string, Pt[]>, gap = 0.045): string[][] {
  const list = ids.filter((id) => (strokes.get(id)?.length ?? 0) > 1);
  const parent = new Map(list.map((id) => [id, id]));
  const find = (a: string): string => {
    while (parent.get(a) !== a) a = parent.get(a)!;
    return a;
  };
  const ends = (id: string) => {
    const p = strokes.get(id)!;
    return [p[0]!, p[p.length - 1]!];
  };
  for (let i = 0; i < list.length; i++)
    for (let j = i + 1; j < list.length; j++) {
      const a = ends(list[i]!),
        b = ends(list[j]!);
      const near = a.some((p) => b.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < gap));
      if (near) parent.set(find(list[i]!), find(list[j]!));
    }
  const groups = new Map<string, string[]>();
  for (const id of list) {
    const root = find(id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(id);
  }
  return [...groups.values()];
}

function resample(path: Pt[], n: number): Pt[] {
  const total = strokeLength(path);
  if (total <= 0 || path.length < 2) return Array.from({ length: n }, () => path[0] ?? [0, 0]);
  const out: Pt[] = [];
  let seg = 0,
    acc = 0;
  for (let k = 0; k < n; k++) {
    const target = (total * k) / (n - 1);
    while (seg < path.length - 2) {
      const l = Math.hypot(path[seg + 1]![0] - path[seg]![0], path[seg + 1]![1] - path[seg]![1]);
      if (acc + l >= target) break;
      acc += l;
      seg++;
    }
    const a = path[seg]!,
      b = path[seg + 1]!;
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-9;
    const t = Math.min(Math.max((target - acc) / l, 0), 1);
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  return out;
}

/** Two roughly parallel strokes drawn as the two sides of a tube -> centreline + radii. */
function twinLineTube(a: Pt[], b: Pt[]): { center: Pt[]; r0: number; r1: number } | null {
  const la = strokeLength(a),
    lb = strokeLength(b);
  if (la <= 0 || lb <= 0 || la / lb > 2.2 || lb / la > 2.2) return null;
  const n = 20;
  const ra = resample(a, n);
  let rb = resample(b, n);
  const same = Math.hypot(ra[0]![0] - rb[0]![0], ra[0]![1] - rb[0]![1]) + Math.hypot(ra[n - 1]![0] - rb[n - 1]![0], ra[n - 1]![1] - rb[n - 1]![1]);
  const flip = Math.hypot(ra[0]![0] - rb[n - 1]![0], ra[0]![1] - rb[n - 1]![1]) + Math.hypot(ra[n - 1]![0] - rb[0]![0], ra[n - 1]![1] - rb[0]![1]);
  if (flip < same) rb = rb.reverse();
  const gaps = ra.map((p, i) => Math.hypot(p[0] - rb[i]![0], p[1] - rb[i]![1]));
  const meanGap = gaps.reduce((s, g) => s + g, 0) / n;
  if (meanGap > 0.45 * ((la + lb) / 2)) return null;
  const center = ra.map((p, i) => [(p[0] + rb[i]![0]) / 2, (p[1] + rb[i]![1]) / 2] as Pt);
  const head = gaps.slice(0, 4).reduce((s, g) => s + g, 0) / 8;
  const tail = gaps.slice(-4).reduce((s, g) => s + g, 0) / 8;
  return { center, r0: Math.max(head, 0.006), r1: Math.max(tail, 0.004) };
}

function normalizeRecipe(raw: unknown, i: number, strokeIds: Set<string>, warn: (m: string) => void): Recipe | null {
  if (!isObj(raw)) return null;
  const id = slug(raw.id ?? raw.name, `part_${i + 1}`);
  const make = (MAKES as readonly string[]).includes(String(raw.make)) ? (raw.make as Make) : null;
  if (!make) {
    warn(`${id}: unknown make "${String(raw.make)}"`);
    return null;
  }
  const strokes = Array.isArray(raw.strokes) ? raw.strokes.map(String).filter((s) => strokeIds.has(s)) : [];
  if (make !== "custom" && strokes.length === 0) {
    warn(`${id}: no valid strokes`);
    return null;
  }
  const part = normalizePart({ ...raw, shapes: raw.shapes ?? [{ type: "box", size: [0.1, 0.1, 0.1] }] }, i, () => {});
  const labels: Record<string, string> = {};
  if (isObj(raw.labels)) for (const [k, v] of Object.entries(raw.labels)) if (typeof v === "string") labels[k] = v.slice(0, 32);
  const hinge = ["top", "bottom", "left", "right"].includes(String(raw.hinge)) ? (raw.hinge as Recipe["hinge"]) : undefined;
  const anchor = ["bottom", "top", "left", "right", "center"].includes(String(raw.anchor)) ? (raw.anchor as Recipe["anchor"]) : undefined;
  let array: Recipe["array"] = null;
  if (isObj(raw.array) && fin(raw.array.count, 1) > 1) {
    const a = raw.array;
    const vec3 = (v: unknown): [number, number, number] | undefined =>
      Array.isArray(v) && v.length >= 3 ? [fin(v[0], 0, -4, 4), fin(v[1], 0, -4, 4), fin(v[2], 0, -4, 4)] : undefined;
    array = {
      mode: a.mode === "linear" ? "linear" : "radial",
      count: Math.round(fin(a.count, 2, 2, 24)),
      step: vec3(a.step),
      axis: a.axis === "x" || a.axis === "z" ? a.axis : "y",
      center: vec3(a.center),
    };
  }
  return {
    id,
    name: part?.name ?? id,
    role: part?.role,
    strokes,
    make,
    axis: raw.axis === "y" ? "y" : raw.axis === "x" ? "x" : undefined,
    depth: raw.depth === undefined ? undefined : fin(raw.depth, 1, 0.01, 6),
    thickness: raw.thickness === undefined ? undefined : fin(raw.thickness, 0.04, 0.003, 2),
    z: raw.z === undefined || raw.z === null ? undefined : fin(raw.z, 0, -3, 3),
    hinge,
    mirror: raw.mirror === "x" || raw.mirror === "z" ? raw.mirror : null,
    on: raw.on ? slug(raw.on, "") || undefined : undefined,
    stick: raw.stick === "surface" || raw.stick === "none" ? raw.stick : undefined,
    anchor,
    hollow: raw.hollow === true,
    color: part?.color ?? "#c9ccd1",
    finish: part?.finish ?? "satin",
    labels,
    shapes: make === "custom" ? softenShapes(part?.shapes ?? [], part?.name ?? id, part?.role) : undefined,
    array,
    section: raw.section === "round" ? "round" : raw.section === "ellipse" ? "ellipse" : undefined,
    fit: normalizeFit(raw.fit),
  };
}

/** A layout fit carried in a stored recipe (or echoed back by a model): bounded numbers only. */
function normalizeFit(v: unknown): RecipeFit | undefined {
  if (!isObj(v)) return undefined;
  const f: RecipeFit = {
    sx: r4(fin(v.sx, 1, 0.2, 5)),
    sy: r4(fin(v.sy, 1, 0.2, 5)),
    dx: r4(fin(v.dx, 0, -3, 3)),
    dy: r4(fin(v.dy, 0, -3, 3)),
  };
  return isIdentityFit(f) ? undefined : f;
}

/** The model's name for a control: by key, else by position (models often reuse example keys). */
function labelFor(recipe: Recipe, key: string): string | undefined {
  const labels = recipe.labels ?? {};
  if (labels[key]) return labels[key];
  const keys = RECIPE_CONTROLS[recipe.make];
  const matching = Object.keys(labels).filter((k) => keys.includes(k));
  if (matching.length > 0) return undefined;
  const values = Object.values(labels);
  const i = keys.indexOf(key);
  return i >= 0 && i < values.length ? values[i] : undefined;
}

function control(pid: string, key: string, recipe: Recipe, kind: Param["kind"], value: number, min: number, max: number, unit = ""): Param {
  const label = labelFor(recipe, key) ?? CONTROL_DEFAULT_LABELS[key] ?? key;
  return {
    id: `${pid}__${key}`,
    label,
    kind,
    value,
    min,
    max,
    step: kind === "angle" ? 1 : 0.01,
    unit: unit || (kind === "factor" ? "×" : kind === "angle" ? "°" : ""),
    affects: [pid],
    description: `${label} of the ${recipe.name.toLowerCase()}`,
  };
}

function shapeCenter(shapes: Shape[]): Vec3 {
  const pts: number[][] = [];
  for (const s of shapes) {
    const anyS = s as Record<string, unknown>;
    for (const key of ["center", "start", "end"]) {
      const v = anyS[key];
      if (Array.isArray(v) && v.every((x) => typeof x === "number")) pts.push(v as number[]);
    }
    if (Array.isArray(anyS.points)) for (const p of anyS.points as unknown[]) if (Array.isArray(p) && p.every((x) => typeof x === "number")) pts.push(p.length === 2 ? [...(p as number[]), 0] : (p as number[]));
  }
  if (!pts.length) return [0, 0, 0];
  const c = [0, 1, 2].map((k) => pts.reduce((s, p) => s + (p[k] ?? 0), 0) / pts.length);
  return [r3(c[0]!), r3(c[1]!), r3(c[2]!)];
}

/** Builds Part + Params for one recipe. */
function compileOne(
  rc: Recipe,
  strokes: Map<string, Pt[]>,
  bboxes: CompileContext,
  warn: (m: string) => void,
): { part: Part; params: Param[] } | null {
  const pid = rc.id;
  const geo = rc.make === "custom" ? null : partGeometry(rc, strokes, bboxes.clean !== false);
  const allPaths = geo ? geo.groups.flatMap((g) => g.paths) : [];
  const pts = allPaths.flat();
  const bb = bboxOf(pts);
  // cleaned / fitted geometry travels inside the shapes; untouched strokes are looked up by id
  const embed = (paths: Pt[][]) => (geo?.derived ? { paths: roundPaths(paths) } : {});
  if (rc.make !== "custom") placeOnSurface(rc, bb, bboxes);
  bboxes.set(pid, bb);
  const surf = rc.make === "custom" ? null : surfaceFor(rc, allPaths, bb);
  if (surf) {
    if (!bboxes.surfaces) bboxes.surfaces = new Map();
    bboxes.surfaces.set(pid, surf);
  }
  const z = rc.z ?? 0;
  const params: Param[] = [];
  const P = (key: string) => `${pid}__${key}`;
  const shapes: Shape[] = [];
  let pivot: Vec3 = [r3(bb.cx), r3(bb.cy), r3(z)];
  let scale: Vec3 | undefined;
  let rotate: Vec3 | undefined;
  let move: Vec3 | undefined;
  let cut: Shape[] | undefined;
  /** a fill fitted inside its container (coffee in a mug) */
  let filled: FittedFill | null = null;
  let smooth = 0;
  const anchorPivot = (a: Recipe["anchor"] | undefined, fallback: NonNullable<Recipe["anchor"]>): Vec3 => {
    switch (a ?? fallback) {
      case "bottom":
        return [r3(bb.cx), r3(bb.y0), r3(z)];
      case "top":
        return [r3(bb.cx), r3(bb.y1), r3(z)];
      case "left":
        return [r3(bb.x0), r3(bb.cy), r3(z)];
      case "right":
        return [r3(bb.x1), r3(bb.cy), r3(z)];
      default:
        return [r3(bb.cx), r3(bb.cy), r3(z)];
    }
  };
  const outlines = () => geo?.groups ?? [];

  switch (rc.make) {
    case "body": {
      const axis = rc.axis ?? (bb.w >= bb.h ? "x" : "y");
      const boxy = rc.section === "round";
      shapes.push({ type: "loft", axis, strokes: rc.strokes, ...embed(allPaths), depthRatio: rc.depth ?? 0.85, shape: boxy ? "round" : "ellipse", ...(boxy ? { uniform: true } : {}) });
      // a lofted body is centred on z = 0; honour an explicit depth offset
      if (z) move = [0, 0, z];
      pivot = anchorPivot(rc.anchor, "center");
      pivot[2] = 0;
      params.push(control(pid, "length", rc, "factor", 1, 0.4, 2.2), control(pid, "girth", rc, "factor", 1, 0.4, 2.2));
      scale = axis === "x" ? [P("length"), P("girth"), P("girth")] : [P("girth"), P("length"), P("girth")];
      smooth = 1;
      break;
    }
    case "round": {
      const axis = rc.axis ?? "y";
      shapes.push({ type: "lathe", axis, strokes: rc.strokes, ...embed(allPaths), wall: rc.hollow ? 0.025 : undefined, center: [r3(bb.cx), 0, r3(z)] });
      if (axis === "x") shapes[0] = { type: "lathe", axis, strokes: rc.strokes, ...embed(allPaths), wall: rc.hollow ? 0.025 : undefined, center: [0, r3(bb.cy), r3(z)] };
      pivot = anchorPivot(rc.anchor, axis === "y" ? "bottom" : "left");
      params.push(control(pid, "width", rc, "factor", 1, 0.4, 2.2), control(pid, "height", rc, "factor", 1, 0.4, 2.2));
      scale = axis === "y" ? [P("width"), P("height"), P("width")] : [P("height"), P("width"), P("width")];
      break;
    }
    case "flat": {
      const base = rc.thickness ?? 0.04;
      const depth = `${r3(base)} * ${P("thickness")}`;
      for (const group of outlines()) {
        // a cleaned outline already has exact corners and smooth curves: don't spline it again
        shapes.push({ type: "extrude", plane: "XY", strokes: group.strokes, ...embed(group.paths), depth, offset: r3(z), round: r3(Math.min(base * 0.3, 0.018)), smooth: !geo?.cleaned });
      }
      pivot = anchorPivot(rc.anchor, "bottom");
      params.push(control(pid, "size", rc, "factor", 1, 0.4, 2.2), control(pid, "thickness", rc, "factor", 1, 0.3, 3));
      scale = [P("size"), P("size"), P("size")];
      break;
    }
    case "puff": {
      // inflate the outline like a balloon: thickest where the shape is widest
      // keep the bulge in proportion to the drawn outline, whatever depth the model asked for
      const g = Math.max(Math.sqrt(bb.w * bb.h), 0.04);
      const base = Math.min(Math.max(rc.depth ?? g * 0.62, g * 0.35), g * 1.25);
      for (const group of outlines()) {
        shapes.push({ type: "inflate", plane: "XY", strokes: group.strokes, ...embed(group.paths), depth: `${r3(base)} * ${P("puffiness")}`, offset: r3(z) });
      }
      pivot = anchorPivot(rc.anchor, "center");
      params.push(control(pid, "size", rc, "factor", 1, 0.4, 2.2), control(pid, "puffiness", rc, "factor", 1, 0.3, 3));
      scale = [P("size"), P("size"), P("size")];
      break;
    }
    case "fold": {
      const hinge = rc.hinge ?? "top";
      const t = rc.thickness ?? 0.035;
      for (const group of outlines()) {
        shapes.push({ type: "extrude", plane: "XY", strokes: group.strokes, ...embed(group.paths), depth: r3(t), offset: 0, round: r3(Math.min(t * 0.35, 0.014)), smooth: !geo?.cleaned });
      }
      params.push(
        control(pid, "span", rc, "factor", 1, 0.3, 2.5),
        control(pid, "tilt", rc, "angle", 0, -60, 60),
        control(pid, "sweep", rc, "angle", 0, -50, 50),
      );
      if (hinge === "top" || hinge === "bottom") {
        pivot = [r3(bb.cx), r3(hinge === "top" ? bb.y1 : bb.y0), 0];
        rotate = [hinge === "top" ? `-90 - ${P("tilt")}` : `90 - ${P("tilt")}`, P("sweep"), 0];
        scale = [1, P("span"), 1];
      } else {
        pivot = [r3(hinge === "left" ? bb.x0 : bb.x1), r3(bb.cy), 0];
        rotate = [P("sweep"), hinge === "left" ? `-90 - ${P("tilt")}` : `90 + ${P("tilt")}`, 0];
        scale = [P("span"), 1, 1];
      }
      if (z) move = [0, 0, r3(z)];
      break;
    }
    case "tube": {
      const paths = allPaths;
      const twin = paths.length === 2 ? twinLineTube(paths[0]!, paths[1]!) : null;
      let points: Vec3[];
      let r0: number, r1: number;
      if (twin) {
        points = twin.center.map(([x, y]) => [r3(x), r3(y), r3(z)] as Vec3);
        // two drawn lines show how thick the person meant it: a model's guess far from that
        // (a trunk drawn wide, built as a twig) gives way to the drawing
        const drawn = (twin.r0 + twin.r1) / 2;
        const t = rc.thickness && rc.thickness >= drawn * 0.7 && rc.thickness <= drawn * 1.4 ? rc.thickness : undefined;
        r0 = t ?? twin.r0;
        r1 = t ?? twin.r1;
      } else {
        const path = chainStrokes(paths);
        // a cleaned straight line needs only its two ends; cleaned curves are already smooth
        const count = geo?.cleaned
          ? path.length === 2
            ? 2
            : Math.min(Math.max(Math.round(strokeLength(path) / 0.06), 6), 24)
          : Math.min(Math.max(Math.round(strokeLength(path) / 0.03), 8), 40);
        points = resample(path, count).map(([x, y]) => [r3(x), r3(y), r3(z)] as Vec3);
        r0 = r1 = rc.thickness ?? Math.max(Math.min(bb.w, bb.h) * 0.09, 0.02);
      }
      shapes.push({
        type: "tube",
        points,
        radius: `${r3(r0)} * ${P("thickness")}`,
        radiusEnd: `${r3(r1)} * ${P("thickness")}`,
        caps: "round",
      });
      const start = points[0]!,
        end = points[points.length - 1]!;
      pivot = [Number(start[0]), Number(start[1]), r3(z)];
      const parentBox = rc.on ? bboxes.get(rc.on) : undefined;
      if (parentBox) {
        const d = (p: Vec3) => Math.hypot(Number(p[0]) - parentBox.cx, Number(p[1]) - parentBox.cy);
        const near = d(start) <= d(end) ? start : end;
        pivot = [Number(near[0]), Number(near[1]), r3(z)];
      }
      params.push(
        control(pid, "thickness", rc, "factor", 1, 0.3, 3),
        control(pid, "length", rc, "factor", 1, 0.3, 2.5),
        control(pid, "size", rc, "factor", 1, 0.4, 2.2),
      );
      // length stretches the tube along the way it was drawn (legs grow, the thing they hold rises)
      const along = Math.abs(Number(end[1]) - Number(start[1])) >= Math.abs(Number(end[0]) - Number(start[0])) && bb.h >= bb.w * 0.6 ? 1 : 0;
      scale = along === 1 ? [P("size"), `${P("size")} * ${P("length")}`, P("size")] : [`${P("size")} * ${P("length")}`, P("size"), P("size")];
      break;
    }
    case "disc": {
      const r = Math.max((bb.w + bb.h) / 4, 0.02);
      const t = rc.thickness ?? Math.max(r * 0.35, 0.02);
      shapes.push({
        type: "cylinder",
        start: [r3(bb.cx), r3(bb.cy), `${r3(z - t / 2)} * ${P("thickness")}`],
        end: [r3(bb.cx), r3(bb.cy), `${r3(z + t / 2)} * ${P("thickness")}`],
        radius: r3(r),
        round: r3(Math.min(t * 0.25, 0.02)),
      });
      if (z) {
        // keep the disc centred on its depth while thickness changes
        shapes[0] = {
          type: "cylinder",
          start: [r3(bb.cx), r3(bb.cy), `${r3(z)} - ${r3(t / 2)} * ${P("thickness")}`],
          end: [r3(bb.cx), r3(bb.cy), `${r3(z)} + ${r3(t / 2)} * ${P("thickness")}`],
          radius: r3(r),
          round: r3(Math.min(t * 0.25, 0.02)),
        };
      }
      pivot = [r3(bb.cx), r3(bb.cy), r3(z)];
      params.push(control(pid, "size", rc, "factor", 1, 0.4, 2.2), control(pid, "thickness", rc, "factor", 1, 0.3, 3));
      scale = [P("size"), P("size"), P("size")];
      break;
    }
    case "ball": {
      const dz = (rc.depth ?? 1) * Math.min(bb.w, bb.h) / 2;
      shapes.push({ type: "ellipsoid", center: [r3(bb.cx), r3(bb.cy), r3(z)], radii: [r3(Math.max(bb.w / 2, 0.01)), r3(Math.max(bb.h / 2, 0.01)), r3(Math.max(dz, 0.01))] });
      pivot = anchorPivot(rc.anchor, "center");
      params.push(control(pid, "size", rc, "factor", 1, 0.4, 2.2));
      scale = [P("size"), P("size"), P("size")];
      break;
    }
    case "box": {
      const d = rc.depth ?? Math.min(bb.w, bb.h);
      shapes.push({ type: "box", center: [r3(bb.cx), r3(bb.cy), r3(z)], size: [r3(Math.max(bb.w, 0.01)), r3(Math.max(bb.h, 0.01)), r3(Math.max(d, 0.01))], round: r3(Math.min(bb.w, bb.h, d) * 0.06) });
      // a hollow box (a planter, a sandbox, a tank) is open at the top
      const opening = rc.hollow ? hollowCut(shapes[0] as Record<string, unknown>) : null;
      if (opening) cut = [opening];
      pivot = anchorPivot(rc.anchor, "bottom");
      params.push(
        control(pid, "width", rc, "factor", 1, 0.4, 2.2),
        control(pid, "height", rc, "factor", 1, 0.4, 2.2),
        control(pid, "depth", rc, "factor", 1, 0.4, 2.2),
      );
      scale = [P("width"), P("height"), P("depth")];
      break;
    }
    case "custom": {
      if (!rc.shapes?.length) {
        warn(`${pid}: custom part without shapes`);
        return null;
      }
      // coffee in a mug, soil in a pot: the container's own inside, up to a fill level
      filled = fillFor(rc, strokes, bboxes);
      if (filled) {
        shapes.push(...filled.shapes);
        if (filled.pivot) pivot = filled.pivot;
        const level = control(pid, "fill", rc, "factor", filled.level, 0.05, 1);
        // the model may have named it ("Coffee level"); "Size" never fits a fill
        const named = rc.labels?.fill ?? Object.values(rc.labels ?? {}).find((l) => /level|fill|full|depth/i.test(l));
        if (named) level.label = named;
        level.description = `How full the ${filled.containerName ?? "container"} is: from the bottom up to the rim`;
        params.push(level);
        break;
      }
      shapes.push(...rc.shapes);
      if (rc.hollow) {
        // an invented container (a glass, a tub) opens at the top so what fills it shows
        const resolved = resolveShapes(rc.shapes, strokes);
        const i = resolved.length === rc.shapes.length ? vesselShapeIndex(resolved) : -1;
        const main = resolved[i];
        if (main?.type === "lathe") shapes[i] = { ...(shapes[i] as Extract<Shape, { type: "lathe" }>), wall: Math.max(Number(main.wall) || 0, VESSEL_WALL) };
        else if (main) {
          const opening = hollowCut(main);
          if (opening) cut = [opening];
        }
      }
      pivot = shapeCenter(rc.shapes);
      params.push(control(pid, "size", rc, "factor", 1, 0.4, 2.2));
      scale = [P("size"), P("size"), P("size")];
      break;
    }
  }
  if (!shapes.length) {
    warn(`${pid}: produced no shapes`);
    return null;
  }
  const fill = filled as FittedFill | null;
  if (fill) rc.on = fill.on;
  const part: Part = {
    id: pid,
    name: rc.name,
    role: rc.role,
    shapes,
    ...(cut ? { cut } : {}),
    mirror: fill ? fill.mirror ?? null : rc.mirror ?? null,
    array: fill
      ? ((fill.array ? structuredClone(fill.array) : null) as ArraySpec | null)
      : rc.array
        ? rc.array.mode === "linear"
          ? { mode: "linear", count: rc.array.count, step: rc.array.step ?? [0.2, 0, 0] }
          : { mode: "radial", count: rc.array.count, axis: rc.array.axis ?? "y", center: rc.array.center ?? [pivot[0], pivot[1], pivot[2]], angle: 360 }
        : null,
    smooth,
    color: rc.color,
    finish: rc.finish,
    pivot,
    move,
    rotate,
    scale,
    on: rc.on,
    ...(rc.stick && !fill ? { stick: rc.stick } : {}),
    // a fill moves, turns and sizes exactly with its container, so it stays inside
    ...(fill ? { follow: "parent" as const } : {}),
  };
  // what this part can hold, for fills compiled after it
  const vessel = fill ? null : vesselOf(rc, part, strokes, bboxes.view);
  if (vessel) (bboxes.vessels ??= new Map()).set(pid, vessel);
  else bboxes.vessels?.delete(pid);
  return { part, params };
}

/** A fill recipe fitted inside the container it belongs to (compiled earlier), or null. */
function fillFor(rc: Recipe, strokes: Map<string, Pt[]>, ctx: CompileContext): FittedFill | null {
  if (!isFillRecipe(rc) || !ctx.vessels?.size || ctx.view === "top") return null;
  const extent = modelExtent(rc, strokes);
  const vessel = findVessel(rc, ctx.vessels, extent);
  return vessel ? fitFill(vessel, extent, `${rc.id}__fill`) : null;
}

export interface CompileResult {
  plan: Plan;
  recipes: Recipe[];
  warnings: string[];
}

/** Compiles one streamed recipe (used while the model is still writing). */
export function compileRecipe(
  raw: unknown,
  index: number,
  strokes: Stroke[],
  bboxes: CompileContext,
  warn: (m: string) => void,
): { part: Part; params: Param[]; recipe: Recipe } | null {
  const sm = new Map(strokes.map((s) => [s.id, s.points as Pt[]]));
  const rc = normalizeRecipe(raw, index, new Set(sm.keys()), warn);
  if (!rc) return null;
  const out = compileOne(rc, sm, bboxes, warn);
  return out ? { ...out, recipe: rc } : null;
}

export function newBBoxCache(view?: string, clean = true): CompileContext {
  const ctx = new Map() as CompileContext;
  ctx.view = view;
  ctx.clean = clean;
  ctx.surfaces = new Map();
  ctx.vessels = new Map();
  return ctx;
}

export interface CompileOptions {
  /** build from cleaned-up strokes (default true); false keeps the exact hand-drawn lines */
  clean?: boolean;
}

/**
 * Compiles the model's full reply (or an object's stored recipes) into a Plan.
 * Unlike the streamed per-part compile, this sees every part at once, so
 * repeated parts are laid out together first (server/plan/layout.ts).
 */
export function compileRecipes(raw: unknown, strokes: Stroke[], opts: CompileOptions = {}): CompileResult {
  const warnings: string[] = [];
  const warn = (m: string) => warnings.length < 60 && warnings.push(m);
  const r = isObj(raw) ? raw : {};
  const clean = opts.clean !== false;
  const header = normalizePlan({ ...r, params: [], parts: [] }).plan;
  const sm = new Map(strokes.map((s) => [s.id, s.points as Pt[]]));
  const strokeIds = new Set(sm.keys());
  const recipes: Recipe[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(r.parts) ? r.parts : [];
  list.forEach((p, i) => {
    const rc = normalizeRecipe(p, i, strokeIds, warn);
    if (!rc) return;
    let id = rc.id;
    let k = 2;
    while (seen.has(id)) id = `${rc.id}_${k++}`;
    rc.id = id;
    seen.add(id);
    recipes.push(rc);
  });
  for (const rc of recipes) if (rc.on && (!seen.has(rc.on) || rc.on === rc.id)) rc.on = undefined;
  // a figure from a photo: clothes on the torso hug it instead of the depth the model guessed
  const figure = isFigure(strokes);
  if (figure) for (const id of fitFigure(recipes, strokes)) warn(`figure: ${id} fitted to the torso`);
  // "Legs" drawn with four separate strokes become four legs
  const split = splitBundles(recipes, sm, (a, b) => !!twinLineTube(a, b), (ids) => outlineGroups(ids, sm));
  recipes.splice(0, recipes.length, ...split.recipes);
  // repeated parts together: equal legs on one floor line, legs at the corners in depth, ...
  const geometry = (rc: Recipe) => {
    const g = partGeometry(rc, sm, clean, false);
    return g.groups.flatMap((x) => x.paths);
  };
  const dropped = layoutRecipes(recipes, geometry, { view: header.view, subject: `${header.subject} ${header.title}`, clean, warn });
  const ctx = newBBoxCache(header.view, clean);
  const parts: Part[] = [];
  const params: Param[] = [];
  const kept: Recipe[] = [];
  for (const rc of recipes) {
    if (dropped.has(rc.id)) continue;
    const out = compileOne(rc, sm, ctx, warn);
    if (!out) continue;
    parts.push(out.part);
    params.push(...out.params);
    kept.push(rc);
  }
  // drop attachments to unknown parts or to themselves
  const ids = new Set(parts.map((p) => p.id));
  for (const p of parts) if (p.on && (!ids.has(p.on) || p.on === p.id)) p.on = undefined;
  for (const rc of kept) if (rc.on && (!ids.has(rc.on) || rc.on === rc.id)) rc.on = undefined;
  const features: Feature[] = header.features.map((f) => ({
    ...f,
    parts: f.parts.flatMap((id) => split.renamed.get(id) ?? [id]).filter((id) => ids.has(id)),
  }));
  let ambiguity: Ambiguity | null = header.ambiguity ?? null;
  // a figure's parts come from the photo's joints: nothing to ask
  if ((ambiguity && ambiguity.options.length < 2) || figure) ambiguity = null;
  if (!parts.length) warn("no usable parts");
  const plan: Plan = { ...header, clean, features, ambiguity, params, parts };
  // coffee in a mug: fitted inside its container, whichever was written first
  refreshFills({ plan, recipes: kept, strokes, values: defaultValues(params) }, "all", (m) => warn(`fill: ${m}`));
  // invented pieces left hanging in the air (a neck under a heart) move until they meet their parent
  touchParents(plan, kept, strokes, defaultValues(plan.params), { log: (m) => warn(`touch: ${m}`) });
  return { plan, recipes: kept, warnings };
}

/** What `refreshFills` works on: an object's plan, recipes, strokes and control values. */
export interface FillModel {
  plan: Plan;
  recipes: Recipe[];
  strokes: Stroke[];
  values: Record<string, number>;
}

/**
 * Fits fills (coffee in a mug, soil in a pot) inside their containers again after parts
 * changed: a new fill, a fill whose container was rebuilt (mirrored, matched, made real), or a
 * fill whose container is gone. A container a fill went into that is solid is made hollow
 * first, so the fill shows. Paint, visibility and the fill level carry over. Mutates the model;
 * returns the ids whose geometry changed (fills and containers made hollow).
 */
export function refreshFills(model: FillModel, changed: Iterable<string> | "all", log?: (m: string) => void): string[] {
  const { plan, recipes, strokes, values } = model;
  const fills = recipes.filter((rc) => isFillRecipe(rc));
  if (!fills.length) return [];
  const all = changed === "all";
  const touched = new Set(all ? [] : changed);
  const sm = new Map(strokes.map((s) => [s.id, s.points as Pt[]]));
  const fillIds = new Set(fills.map((r) => r.id));
  // every container first, as the object has it now
  const ctx = newBBoxCache(plan.view, plan.clean !== false);
  recipes.forEach((r, i) => !fillIds.has(r.id) && compileRecipe(r, i, strokes, ctx, () => {}));
  const out = new Set<string>();
  for (const rc of fills) {
    const part = plan.parts.find((p) => p.id === rc.id);
    if (!part) continue;
    let vessel = ctx.view === "top" ? null : findVessel(rc, ctx.vessels!, modelExtent(rc, sm));
    const due = all || touched.has(rc.id) || (vessel && touched.has(vessel.id)) || (part.follow === "parent") !== !!vessel;
    if (!due) continue;
    // a solid container gets a wall and an open top, or the fill would be hidden inside it
    if (vessel && !vessel.hollow) {
      const host = recipes.find((r) => r.id === vessel!.id);
      const hostPart = plan.parts.find((p) => p.id === vessel!.id);
      if (host && hostPart) {
        host.hollow = true;
        const again = compileRecipe(host, recipes.indexOf(host), strokes, ctx, () => {});
        const now = ctx.vessels!.get(host.id);
        if (again && now?.hollow) {
          // only the geometry changes: paint, controls and any move / turn / size stay
          hostPart.shapes = again.part.shapes;
          if (again.part.cut) hostPart.cut = again.part.cut;
          vessel = now;
          out.add(host.id);
          log?.(`${host.id} made hollow for ${rc.id}`);
        } else host.hollow = false;
      }
    }
    const index = recipes.indexOf(rc);
    const compiled = compileRecipe(rc, index, strokes, ctx, () => {});
    if (!compiled) continue;
    const next = compiled.part;
    next.color = part.color;
    next.finish = part.finish;
    if (part.visible !== undefined) next.visible = part.visible;
    plan.parts[plan.parts.indexOf(part)] = next;
    recipes[index] = compiled.recipe;
    plan.params = plan.params.filter((p) => !p.id.startsWith(`${rc.id}__`));
    for (const p of compiled.params) {
      plan.params.push(p);
      if (!(p.id in values)) values[p.id] = p.value;
    }
    for (const k of Object.keys(values)) if (k.startsWith(`${rc.id}__`) && !compiled.params.some((p) => p.id === k)) delete values[k];
    out.add(rc.id);
    if (next.follow) log?.(`${rc.id} fitted inside ${next.on}`);
  }
  return [...out];
}
