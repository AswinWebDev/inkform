/**
 * Part transforms shared by the server (what Blender bakes into node
 * transforms) and the browser (instant previews while a slider moves).
 *
 * A part's points map as  p' = pivot + move + R * S * (p - pivot),
 * with R = Rz * Ry * Rx from Euler degrees (Blender "XYZ", three.js "ZYX").
 * A part attached to a parent ("on") keeps its own rotation and scale but its
 * pivot follows wherever the parent's transform carries it. A part that follows
 * its parent (a fill inside its container) takes the parent's whole transform.
 */
import { evaluate } from "./expr.ts";
import type { Num } from "./plan.ts";

export type V3 = [number, number, number];
type M3 = [number, number, number, number, number, number, number, number, number];

export interface TransformSource {
  id: string;
  on?: string;
  pivot?: Num[];
  move?: Num[];
  rotate?: Num[];
  scale?: Num[];
  /** "parent": the part moves, turns and sizes exactly with its parent (a fill in its container) */
  follow?: "parent";
}

export interface PartTransform {
  pivot: V3;
  /** own move plus the offset inherited from the parent chain */
  move: V3;
  rotate: V3;
  scale: V3;
}

const D2R = Math.PI / 180;

export function rotationMatrix([rx, ry, rz]: V3): M3 {
  const cx = Math.cos(rx * D2R),
    sx = Math.sin(rx * D2R);
  const cy = Math.cos(ry * D2R),
    sy = Math.sin(ry * D2R);
  const cz = Math.cos(rz * D2R),
    sz = Math.sin(rz * D2R);
  // Rz * Ry * Rx
  return [
    cz * cy,
    cz * sy * sx - sz * cx,
    cz * sy * cx + sz * sx,
    sz * cy,
    sz * sy * sx + cz * cx,
    sz * sy * cx - cz * sx,
    -sy,
    cy * sx,
    cy * cx,
  ];
}

function mul(m: M3, v: V3): V3 {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
}

export function applyTransform(t: PartTransform, p: V3): V3 {
  const local: V3 = [(p[0] - t.pivot[0]) * t.scale[0], (p[1] - t.pivot[1]) * t.scale[1], (p[2] - t.pivot[2]) * t.scale[2]];
  const r = mul(rotationMatrix(t.rotate), local);
  return [t.pivot[0] + t.move[0] + r[0], t.pivot[1] + t.move[1] + r[1], t.pivot[2] + t.move[2] + r[2]];
}

function ev(v: Num | undefined, vars: Record<string, number>, fallback: number, lo: number, hi: number): number {
  if (v === undefined || v === null) return fallback;
  try {
    const n = evaluate(v, vars);
    return Math.min(Math.max(n, lo), hi);
  } catch {
    return fallback;
  }
}

function ev3(v: Num[] | undefined, vars: Record<string, number>, fallback: V3, lo: number, hi: number): V3 {
  if (!v) return fallback;
  return [ev(v[0], vars, fallback[0], lo, hi), ev(v[1], vars, fallback[1], lo, hi), ev(v[2], vars, fallback[2], lo, hi)];
}

/**
 * Evaluates every part's transform for the given parameter values.
 * `defaultPivot` supplies a pivot for parts that don't declare one.
 */
export function computeTransforms(
  parts: TransformSource[],
  vars: Record<string, number>,
  defaultPivot: (id: string) => V3 = () => [0, 0, 0],
): Map<string, PartTransform> {
  const byId = new Map(parts.map((p) => [p.id, p]));
  const own = new Map<string, PartTransform>();
  for (const p of parts) {
    own.set(p.id, {
      pivot: ev3(p.pivot, vars, defaultPivot(p.id), -12, 12),
      move: ev3(p.move, vars, [0, 0, 0], -8, 8),
      rotate: ev3(p.rotate, vars, [0, 0, 0], -720, 720),
      scale: ev3(p.scale, vars, [1, 1, 1], 0.02, 20),
    });
  }
  const out = new Map<string, PartTransform>();
  const visiting = new Set<string>();
  const resolve = (id: string): PartTransform => {
    const done = out.get(id);
    if (done) return done;
    const t = own.get(id)!;
    const src = byId.get(id)!;
    let result = t;
    if (src.on && src.on !== id && byId.has(src.on) && !visiting.has(src.on)) {
      visiting.add(id);
      const parent = resolve(src.on);
      visiting.delete(id);
      if (src.follow === "parent") {
        // the same transform as the parent: its geometry is made in the parent's frame
        result = { pivot: [...parent.pivot], move: [...parent.move], rotate: [...parent.rotate], scale: [...parent.scale] };
        out.set(id, result);
        return result;
      }
      const carried = applyTransform(parent, t.pivot);
      result = {
        ...t,
        move: [
          t.move[0] + carried[0] - t.pivot[0],
          t.move[1] + carried[1] - t.pivot[1],
          t.move[2] + carried[2] - t.pivot[2],
        ],
      };
    }
    out.set(id, result);
    return result;
  };
  for (const p of parts) resolve(p.id);
  return out;
}
