/**
 * Turns model-written JSON into a valid Plan. Lenient: bad fields are dropped
 * or defaulted and reported as warnings instead of failing the whole object,
 * because one malformed part should not cost the user their drawing.
 */
import { isOutline, outlinePoints } from "../../shared/outlines.ts";
import {
  FINISHES,
  SHAPE_TYPES,
  type Ambiguity,
  type ArraySpec,
  type Feature,
  type Finish,
  type Num,
  type Param,
  type ParamKind,
  type Part,
  type Plan,
  type Shape,
  type Vec2,
  type Vec3,
} from "../../shared/plan.ts";

export const LIMITS = {
  parts: 32,
  shapesPerPart: 10,
  points: 160,
  sections: 40,
  params: 24,
  features: 8,
  arrayCount: 48,
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function slug(v: unknown, fallback: string): string {
  const s = String(v ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^(\d)/, "p_$1")
    .slice(0, 40);
  return s || fallback;
}

function str(v: unknown, fallback = "", max = 120): string {
  if (typeof v !== "string") return fallback;
  return v.trim().slice(0, max) || fallback;
}

function num(v: unknown): Num | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && v.length <= 200) return v.trim();
  return undefined;
}

function finite(v: unknown, fallback: number): number {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

function vec(v: unknown, n: 2): Vec2 | undefined;
function vec(v: unknown, n: 3): Vec3 | undefined;
function vec(v: unknown, n: number): Num[] | undefined {
  if (!Array.isArray(v) || v.length < n) return undefined;
  const out = v.slice(0, n).map(num);
  return out.every((x) => x !== undefined) ? (out as Num[]) : undefined;
}

function points2(v: unknown): Vec2[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.map((p) => vec(p, 2)).filter((p): p is Vec2 => !!p);
  return out.length ? out.slice(0, LIMITS.points) : undefined;
}

function points3(v: unknown): Vec3[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .map((p) => (Array.isArray(p) && p.length === 2 ? [...p, 0] : p))
    .map((p) => vec(p, 3))
    .filter((p): p is Vec3 => !!p);
  return out.length ? out.slice(0, LIMITS.points) : undefined;
}

/**
 * A named outline ({"outline":"heart","center":[x,y,z],"size":[w,h]}) becomes exact points in
 * the shape's plane plus its depth offset; numbers only (expressions are not allowed here).
 */
function namedOutline(raw: Record<string, unknown>): { points: Vec2[]; offset: number } | null {
  if (!isOutline(raw.outline)) return null;
  const c = Array.isArray(raw.center) ? raw.center.map((v) => finite(v, 0)) : [0, 0, 0];
  const [cx, cy, cz] = [c[0] ?? 0, c[1] ?? 0, c[2] ?? 0];
  const sz = Array.isArray(raw.size) ? raw.size.map((v) => Math.min(Math.max(Math.abs(finite(v, 0.5)), 0.01), 8)) : [0.5, 0.5];
  const size: [number, number] = [sz[0] ?? 0.5, sz[1] ?? sz[0] ?? 0.5];
  const p = plane(raw.plane);
  // XY: (x, y) at depth z; XZ: (x, z) at height y; ZY: (z, y) at x
  const [center, offset]: [[number, number], number] = p === "XZ" ? [[cx, cz], cy] : p === "ZY" ? [[cz, cy], cx] : [[cx, cy], cz];
  const opts = { points: finite(raw.points_count ?? raw.tips, 5), round: finite(raw.round, 0.3) };
  return { points: outlinePoints(raw.outline, center, size, opts), offset };
}

function strokeIds(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const ids = v.map((s) => String(s).trim()).filter((s) => /^s\d{1,4}$/.test(s));
  return ids.length ? ids.slice(0, 40) : undefined;
}

function axis(v: unknown, fallback: "x" | "y" | "z") {
  const a = String(v ?? "").toLowerCase();
  return a === "x" || a === "y" || a === "z" ? a : fallback;
}

function plane(v: unknown) {
  const p = String(v ?? "").toUpperCase();
  if (p === "XY" || p === "YX") return "XY";
  if (p === "XZ" || p === "ZX") return "XZ";
  if (p === "ZY" || p === "YZ") return "ZY";
  return "XY";
}

function bool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function shape(raw: unknown, warn: (m: string) => void): Shape | null {
  if (!isObj(raw)) return null;
  const type = String(raw.type ?? "").toLowerCase();
  if (!SHAPE_TYPES.includes(type as Shape["type"])) {
    warn(`unknown shape type "${type}"`);
    return null;
  }
  const opt = <T>(v: T | undefined) => v;
  switch (type) {
    case "box": {
      const center = vec(raw.center, 3) ?? [0, 0, 0];
      const size = vec(raw.size, 3);
      if (!size) return warn("box without size"), null;
      return { type, center, size, round: opt(num(raw.round)) };
    }
    case "ellipsoid":
    case "sphere": {
      const center = vec(raw.center, 3) ?? [0, 0, 0];
      let radii = vec(raw.radii, 3);
      if (!radii && num(raw.radius) !== undefined) radii = [num(raw.radius)!, num(raw.radius)!, num(raw.radius)!];
      if (!radii) return warn("ellipsoid without radii"), null;
      return { type: "ellipsoid", center, radii };
    }
    case "cylinder": {
      const start = vec(raw.start, 3);
      const end = vec(raw.end, 3);
      const radius = num(raw.radius);
      if (!start || !end || radius === undefined) return warn("cylinder needs start, end, radius"), null;
      return { type, start, end, radius, radiusEnd: opt(num(raw.radiusEnd)), round: opt(num(raw.round)) };
    }
    case "torus": {
      const radius = num(raw.radius);
      const thickness = num(raw.thickness);
      if (radius === undefined || thickness === undefined) return warn("torus needs radius, thickness"), null;
      return {
        type,
        center: vec(raw.center, 3) ?? [0, 0, 0],
        axis: axis(raw.axis, "z"),
        radius,
        thickness,
        arc: opt(num(raw.arc)),
        startAngle: opt(num(raw.startAngle)),
      };
    }
    case "extrude": {
      const named = namedOutline(raw);
      if (named) {
        return { type, plane: plane(raw.plane), points: named.points, depth: num(raw.depth) ?? 0.1, offset: named.offset, round: opt(num(raw.round)), smooth: false };
      }
      const points = points2(raw.points);
      const strokes = strokeIds(raw.strokes);
      const depth = num(raw.depth);
      if ((!points || points.length < 3) && !strokes) return warn("extrude needs 3+ points or strokes"), null;
      return {
        type,
        plane: plane(raw.plane),
        points: points && points.length >= 3 ? points : undefined,
        strokes: points && points.length >= 3 ? undefined : strokes,
        depth: depth ?? 0.1,
        offset: opt(num(raw.offset)),
        round: opt(num(raw.round)),
        smooth: bool(raw.smooth),
      };
    }
    case "inflate": {
      const named = namedOutline(raw);
      if (named) return { type, plane: plane(raw.plane), points: named.points, depth: num(raw.depth) ?? 0.2, offset: named.offset, smooth: true };
      const points = points2(raw.points);
      const strokes = strokeIds(raw.strokes);
      if ((!points || points.length < 3) && !strokes) return warn("inflate needs 3+ points or strokes"), null;
      return {
        type,
        plane: plane(raw.plane),
        points: points && points.length >= 3 ? points : undefined,
        strokes: points && points.length >= 3 ? undefined : strokes,
        depth: num(raw.depth) ?? 0.2,
        offset: opt(num(raw.offset)),
        smooth: bool(raw.smooth),
      };
    }
    case "lathe": {
      const profile = points2(raw.profile);
      const strokes = strokeIds(raw.strokes);
      if ((!profile || profile.length < 2) && !strokes) return warn("lathe needs profile or strokes"), null;
      return {
        type,
        axis: axis(raw.axis, "y"),
        center: vec(raw.center, 3),
        profile: profile && profile.length >= 2 ? profile : undefined,
        strokes: profile && profile.length >= 2 ? undefined : strokes,
        range: vec(raw.range, 2),
        wall: opt(num(raw.wall)),
        smooth: bool(raw.smooth),
      };
    }
    case "loft": {
      const strokes = strokeIds(raw.strokes);
      const sections = Array.isArray(raw.sections)
        ? raw.sections
            .filter(isObj)
            .map((s) => {
              const at = num(s.at);
              let size = vec(s.size, 2);
              if (!size && num(s.width) !== undefined && num(s.height) !== undefined) size = [num(s.height)!, num(s.width)!];
              if (at === undefined || !size) return null;
              return { at, size, center: vec(s.center, 2) };
            })
            .filter((s): s is NonNullable<typeof s> => !!s)
            .slice(0, LIMITS.sections)
        : undefined;
      if ((!sections || sections.length < 2) && !strokes) return warn("loft needs 2+ sections or strokes"), null;
      const shp = String(raw.shape ?? "ellipse");
      return {
        type,
        axis: axis(raw.axis, "x"),
        sections: sections && sections.length >= 2 ? sections : undefined,
        strokes: sections && sections.length >= 2 ? undefined : strokes,
        range: vec(raw.range, 2),
        depthRatio: opt(num(raw.depthRatio)),
        shape: shp === "rect" || shp === "round" ? shp : "ellipse",
        smooth: bool(raw.smooth),
      };
    }
    case "tube": {
      const points = points3(raw.points);
      const strokes = strokeIds(raw.strokes);
      const radius = num(raw.radius);
      if ((!points || points.length < 2) && !strokes) return warn("tube needs 2+ points or strokes"), null;
      return {
        type,
        points: points && points.length >= 2 ? points : undefined,
        strokes: points && points.length >= 2 ? undefined : strokes,
        z: opt(num(raw.z)),
        radius: radius ?? 0.04,
        radiusEnd: opt(num(raw.radiusEnd)),
        closed: bool(raw.closed),
        smooth: bool(raw.smooth),
        caps: raw.caps === "flat" ? "flat" : raw.caps === "round" ? "round" : undefined,
      };
    }
  }
  return null;
}

function color(v: unknown): string {
  const s = String(v ?? "").trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(s)) return ("#" + [...s.slice(1)].map((c) => c + c).join("")).toLowerCase();
  return "#c9ccd1";
}

function finish(v: unknown): Finish {
  const s = String(v ?? "").toLowerCase();
  if ((FINISHES as readonly string[]).includes(s)) return s as Finish;
  if (s === "plastic" || s === "paint" || s === "gloss") return "glossy";
  if (s === "metallic" || s === "steel" || s === "iron") return "metal";
  if (s === "porcelain") return "ceramic";
  if (s === "cloth" || s === "felt") return "fabric";
  if (s === "emissive" || s === "light") return "glow";
  return "satin";
}

function arraySpec(raw: unknown): ArraySpec | null {
  if (!isObj(raw)) return null;
  const count = num(raw.count);
  if (count === undefined) return null;
  if (String(raw.mode) === "radial") {
    return {
      mode: "radial",
      count,
      axis: axis(raw.axis, "y"),
      center: vec(raw.center, 3),
      angle: num(raw.angle),
    };
  }
  const step = vec(raw.step, 3);
  if (!step) return null;
  return { mode: "linear", count, step };
}

const PARAM_KINDS: ParamKind[] = ["length", "angle", "count", "factor", "toggle"];

function param(raw: unknown, warn: (m: string) => void): Param | null {
  if (!isObj(raw)) return null;
  const id = slug(raw.id, "");
  if (!id) return warn("parameter without id"), null;
  const kind = (PARAM_KINDS.includes(raw.kind as ParamKind) ? raw.kind : "factor") as ParamKind;
  let min = finite(raw.min, kind === "toggle" ? 0 : 0);
  let max = finite(raw.max, kind === "toggle" ? 1 : 1);
  if (kind === "toggle") {
    min = 0;
    max = 1;
  }
  if (max < min) [min, max] = [max, min];
  if (max === min) max = min + 1;
  let value = finite(raw.value, (min + max) / 2);
  value = Math.min(Math.max(value, min), max);
  if (kind === "count" || kind === "toggle") value = Math.round(value);
  const step = finite(raw.step, kind === "count" || kind === "toggle" ? 1 : kind === "angle" ? 1 : (max - min) / 100);
  return {
    id,
    label: str(raw.label, id.replace(/_/g, " "), 40),
    kind,
    value,
    min,
    max,
    step: step > 0 ? step : (max - min) / 100,
    unit: str(raw.unit, "", 8) || undefined,
    affects: Array.isArray(raw.affects) ? raw.affects.map((a) => slug(a, "")).filter(Boolean) : undefined,
    description: str(raw.description, "", 160) || undefined,
  };
}

export function normalizePlan(raw: unknown): { plan: Plan; warnings: string[] } {
  const warnings: string[] = [];
  const warn = (m: string) => {
    if (warnings.length < 60) warnings.push(m);
  };
  const r = isObj(raw) ? raw : {};

  const params: Param[] = [];
  const seenParams = new Set<string>();
  for (const p of Array.isArray(r.params) ? r.params : []) {
    const np = param(p, warn);
    if (np && !seenParams.has(np.id) && params.length < LIMITS.params) {
      seenParams.add(np.id);
      params.push(np);
    }
  }

  const parts: Part[] = [];
  const seenParts = new Set<string>();
  for (const [i, p] of (Array.isArray(r.parts) ? r.parts : []).entries()) {
    const np = normalizePart(p, i, warn);
    if (!np) continue;
    let id = np.id;
    let k = 2;
    while (seenParts.has(id) || seenParams.has(id)) id = `${np.id}_${k++}`;
    np.id = id;
    seenParts.add(id);
    if (parts.length < LIMITS.parts) parts.push(np);
  }

  const features: Feature[] = (Array.isArray(r.features) ? r.features : [])
    .map((f): Feature | null => {
      if (typeof f === "string") return { text: f.slice(0, 80), parts: [] };
      if (!isObj(f)) return null;
      const text = str(f.text, "", 80);
      if (!text) return null;
      const fp = Array.isArray(f.parts)
        ? f.parts.map((x) => slug(x, "")).filter((x) => x && (seenParts.size === 0 || seenParts.has(x)))
        : [];
      return { text, parts: fp };
    })
    .filter((f): f is Feature => !!f)
    .slice(0, LIMITS.features);

  let ambiguity: Ambiguity | null = null;
  if (isObj(r.ambiguity) && Array.isArray(r.ambiguity.options)) {
    const options = r.ambiguity.options
      .filter(isObj)
      .map((o) => ({ label: str(o.label, "", 40), description: str(o.description, "", 140) }))
      .filter((o) => o.label)
      .slice(0, 3);
    const question = str(r.ambiguity.question, "", 120);
    if (question && options.length >= 2) ambiguity = { question, options };
  }

  const view = ["side", "front", "top", "three_quarter"].includes(String(r.view)) ? (r.view as Plan["view"]) : "side";
  const plan: Plan = {
    subject: str(r.subject, "object", 60),
    title: str(r.title, str(r.subject, "Untitled", 40), 40),
    view,
    up: r.up === "z" || view === "top" ? "z" : "y",
    features,
    ambiguity,
    params,
    parts,
  };
  if (parts.length === 0) warn("plan has no usable parts");
  return { plan, warnings };
}

export function normalizePart(p: unknown, i: number, warn: (m: string) => void): Part | null {
  if (!isObj(p)) return null;
  const id = slug(p.id ?? p.name, `part_${i + 1}`);
  const w = (m: string) => warn(`${id}: ${m}`);
  const rawShapes = Array.isArray(p.shapes) ? p.shapes : isObj(p.shape) ? [p.shape] : [];
  const shapes = rawShapes
    .map((s) => shape(s, w))
    .filter((s): s is Shape => !!s)
    .slice(0, LIMITS.shapesPerPart);
  if (shapes.length === 0) {
    w("no valid shapes, skipped");
    return null;
  }
  const cut = (Array.isArray(p.cut) ? p.cut : [])
    .map((s) => shape(s, w))
    .filter((s): s is Shape => !!s)
    .slice(0, 6);
  const mirror = p.mirror === "x" || p.mirror === "z" ? p.mirror : null;
  return {
    id,
    name: str(p.name, id.replace(/_/g, " "), 40),
    role: str(p.role, "", 100) || undefined,
    shapes,
    cut: cut.length ? cut : undefined,
    mirror,
    array: arraySpec(p.array),
    smooth: Math.min(Math.max(Math.round(finite(p.smooth, 0)), 0), 2),
    color: color(p.color),
    finish: finish(p.finish),
    pivot: vec(p.pivot, 3),
    move: vec(p.move, 3),
    rotate: vec(p.rotate, 3),
    scale: vec(p.scale, 3),
    visible: num(p.visible),
    on: p.on ? slug(p.on, "") || undefined : undefined,
  };
}

const SOFT_WORDS = [
  "balloon", "heart", "pillow", "cushion", "cloud", "blob", "plush", "plushie", "bean", "beanbag", "marshmallow", "jelly",
  "slime", "bubble", "puff", "bun", "dough", "mochi", "pouf", "squishy", "cotton", "ghost", "teddy", "stuffed", "soft",
  "inflatable", "float", "gummy", "candy", "sweet", "bread", "loaf", "cookie", "dumpling",
];

/**
 * Safety net for model-written geometry: a deep extrude of a soft thing (a heart balloon,
 * a pillow) would be a flat-sided slab, so it becomes an inflated outline of the same size.
 */
export function softenShapes(shapes: Shape[], name: string, role?: string): Shape[] {
  const words = `${name} ${role ?? ""}`.toLowerCase().split(/[^a-z]+/).map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));
  if (!words.some((w) => SOFT_WORDS.includes(w))) return shapes;
  return shapes.map((s) => {
    if (s.type !== "extrude" || !s.points || typeof s.depth !== "number") return s;
    const pts = s.points.filter((p): p is [number, number] => typeof p[0] === "number" && typeof p[1] === "number");
    if (pts.length < 3) return s;
    const w = Math.max(...pts.map((p) => p[0])) - Math.min(...pts.map((p) => p[0]));
    const h = Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1]));
    if (s.depth < 0.45 * Math.min(w, h)) return s;
    return { type: "inflate", plane: s.plane, points: s.points, depth: s.depth, offset: s.offset, smooth: true } as Shape;
  });
}
