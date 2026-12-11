/**
 * Decorations that sit on another part (confetti on a balloon, spots on a ladybird,
 * eyes on a head, a highlight on glass) are moved onto that part's real surface by a
 * fixed Blender op (`stick_to_parent` in blender/worker.py). This file decides which
 * parts stick and builds the numbers-only payload the worker needs: the parent's
 * resolved shapes and transform. Model text never reaches Blender.
 */
import type { ConcretePart, Part } from "../../shared/plan.ts";

/** pieces that decorate a surface */
const STICK_WORDS = [
  "confetti", "sprinkle", "spot", "dot", "polka", "speck", "speckle", "freckle", "fleck", "eye", "pupil", "eyeball",
  "logo", "sticker", "decal", "emblem", "badge", "patch", "label", "highlight", "shine", "glint", "sparkle", "glitter",
  "stud", "rivet", "bolt", "gem", "jewel", "sequin", "bead", "button", "seed", "chip", "pepperoni", "topping",
  "star", "heart", "decoration", "ornament", "pattern", "print", "marking", "mark", "blush", "cheek", "nose", "mouth",
  "smile", "wart", "scale", "rhinestone", "pearl", "dimple", "hole", "vent",
];
/** structural pieces keep the model's placement: they hang off, stand on or stick out of the parent */
const NEVER_WORDS = [
  "string", "neck", "knot", "handle", "leg", "arm", "wheel", "stand", "base", "pole", "stem", "stick", "rope", "chain",
  "wing", "tail", "antenna", "ear", "horn", "hat", "propeller", "blade", "fin", "candle", "wick", "flame", "body",
  "trunk", "branch", "lid", "cap", "spout", "strap", "ribbon", "bow", "key", "screen", "door", "window",
];
const DECOR_SHAPES = new Set(["box", "ellipsoid", "cylinder", "torus", "tube"]);

/** lowercase words, singular */
export function nameWords(...texts: (string | undefined)[]): string[] {
  return texts
    .filter((t): t is string => !!t)
    .join(" ")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("es") && /(ch|sh|x|ss)es$/.test(w) ? w.slice(0, -2) : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/** By name alone (cheap, for deciding which children to rebuild with a parent). */
export function sticksByName(part: Pick<Part, "on" | "name" | "role" | "stick">): boolean {
  if (!part.on) return false;
  if (part.stick === "surface") return true;
  if (part.stick === "none") return false;
  const w = nameWords(part.name, part.role);
  // the part's own name decides first ("eye patch" is a patch; "balloon neck" is a neck)
  const own = nameWords(part.name);
  if (own.some((x) => NEVER_WORDS.includes(x))) return false;
  return w.some((x) => STICK_WORDS.includes(x));
}

export interface Box3 {
  lo: [number, number, number];
  hi: [number, number, number];
}

const num = (v: unknown, f = 0) => (typeof v === "number" && Number.isFinite(v) ? v : f);
const v3 = (v: unknown): [number, number, number] | null =>
  Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((x) => typeof x === "number" && Number.isFinite(x)) ? [v[0], v[1], v[2]] : null;

/** Approximate box of one resolved shape (plan frame, before transforms). */
export function shapeBox(s: Record<string, unknown>): Box3 | null {
  const pts: [number, number, number][] = [];
  const grow = (c: [number, number, number], r: [number, number, number]) => {
    pts.push([c[0] - r[0], c[1] - r[1], c[2] - r[2]], [c[0] + r[0], c[1] + r[1], c[2] + r[2]]);
  };
  switch (s.type) {
    case "box": {
      const c = v3(s.center), z = v3(s.size);
      if (c && z) grow(c, [z[0] / 2, z[1] / 2, z[2] / 2]);
      break;
    }
    case "ellipsoid": {
      const c = v3(s.center), r = v3(s.radii);
      if (c && r) grow(c, r);
      break;
    }
    case "cylinder": {
      const a = v3(s.start), b = v3(s.end);
      const r = Math.max(num(s.radius), num(s.radiusEnd));
      if (a && b) grow(a, [r, r, r]), grow(b, [r, r, r]);
      break;
    }
    case "torus": {
      const c = v3(s.center);
      const r = num(s.radius) + num(s.thickness);
      if (c) grow(c, [r, r, r]);
      break;
    }
    case "tube": {
      const r = Math.max(num(s.radius), num(s.radiusEnd));
      for (const p of Array.isArray(s.points) ? s.points : []) {
        const q = v3(p);
        if (q) grow(q, [r, r, r]);
      }
      break;
    }
    case "extrude":
    case "inflate": {
      const off = num(s.offset);
      const half = num(s.depth) / 2;
      for (const p of Array.isArray(s.points) ? s.points : []) {
        if (!Array.isArray(p) || p.length < 2) continue;
        const [u, v] = [num(p[0]), num(p[1])];
        if (s.plane === "XZ") pts.push([u, off - half, v], [u, off + half, v]);
        else if (s.plane === "ZY") pts.push([off - half, v, u], [off + half, v, u]);
        else pts.push([u, v, off - half], [u, v, off + half]);
      }
      break;
    }
    case "lathe": {
      const c = v3(s.center) ?? [0, 0, 0];
      const prof = (Array.isArray(s.profile) ? s.profile : []) as number[][];
      if (!prof.length) break;
      const r = Math.max(...prof.map((p) => num(p[0])));
      const hs = prof.map((p) => num(p[1]));
      const [h0, h1] = [Math.min(...hs), Math.max(...hs)];
      if (s.axis === "x") pts.push([c[0] + h0, c[1] - r, c[2] - r], [c[0] + h1, c[1] + r, c[2] + r]);
      else pts.push([c[0] - r, c[1] + h0, c[2] - r], [c[0] + r, c[1] + h1, c[2] + r]);
      break;
    }
    case "loft": {
      for (const sec of (Array.isArray(s.sections) ? s.sections : []) as { at: number; size: number[]; center: number[] }[]) {
        const [a, w, d, c0, c1] = [num(sec.at), num(sec.size?.[0]) / 2, num(sec.size?.[1]) / 2, num(sec.center?.[0]), num(sec.center?.[1])];
        if (s.axis === "y") pts.push([c0 - w, a, c1 - d], [c0 + w, a, c1 + d]);
        else pts.push([a, c0 - w, c1 - d], [a, c0 + w, c1 + d]);
      }
      break;
    }
  }
  if (!pts.length) return null;
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) for (let k = 0; k < 3; k++) (lo[k] = Math.min(lo[k]!, p[k]!)), (hi[k] = Math.max(hi[k]!, p[k]!));
  return { lo, hi };
}

export function unionBoxes(boxes: (Box3 | null)[]): Box3 | null {
  const bs = boxes.filter((b): b is Box3 => !!b);
  if (!bs.length) return null;
  return {
    lo: [0, 1, 2].map((k) => Math.min(...bs.map((b) => b.lo[k]!))) as [number, number, number],
    hi: [0, 1, 2].map((k) => Math.max(...bs.map((b) => b.hi[k]!))) as [number, number, number],
  };
}

const size = (b: Box3) => Math.max(b.hi[0] - b.lo[0], b.hi[1] - b.lo[1], b.hi[2] - b.lo[2]);

/**
 * Whether a part's pieces are moved onto its parent's surface. An explicit
 * `stick:"surface"` decides; otherwise a decoration by name whose pieces are small next to
 * the parent and near it. Parts drawn with the person's strokes keep their own placement.
 */
export function shouldStick(part: Part, child: ConcretePart, parent: ConcretePart | undefined): boolean {
  if (!parent || !parent.shapes.length || !child.shapes.length || !part.on) return false;
  if (!sticksByName(part)) return false;
  if (part.stick === "surface") return true;
  if (!child.shapes.every((s) => DECOR_SHAPES.has(String(s.type)))) return false;
  const pb = unionBoxes(parent.shapes.map(shapeBox));
  if (!pb) return false;
  const ps = size(pb);
  const pad = ps * 0.5;
  for (const s of child.shapes) {
    const b = shapeBox(s);
    if (!b || size(b) > ps * 0.35) return false;
    const c = [0, 1, 2].map((k) => (b.lo[k]! + b.hi[k]!) / 2);
    if (c.some((v, k) => v < pb.lo[k]! - pad || v > pb.hi[k]! + pad)) return false;
  }
  return true;
}

/** What the Blender worker needs of the parent: resolved numbers only. */
export function stickPayload(parent: ConcretePart): Record<string, unknown> {
  return {
    shapes: parent.shapes,
    array: parent.array ?? null,
    mirror: parent.mirror ?? null,
    pivot: parent.pivot,
    move: parent.move,
    rotate: parent.rotate,
    scale: parent.scale,
  };
}

/** Ids plus the children that stick to any of them (rebuilt so they follow the parent). */
export function withStuckChildren(parts: Part[], ids: Iterable<string>): string[] {
  const out = [...new Set(ids)];
  const seen = new Set(out);
  for (let i = 0; i < out.length; i++) {
    for (const p of parts) {
      if (p.on === out[i] && !seen.has(p.id) && sticksByName(p)) {
        seen.add(p.id);
        out.push(p.id);
      }
    }
  }
  return out;
}
