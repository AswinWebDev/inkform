/**
 * "Make it real": how each part of an object should look and move.
 *
 * A text model picks, per part, a surface treatment, a realistic material and
 * a motion from the fixed menus below (server/llm/look.ts). Blender applies the
 * surface treatment with fixed operations (blender/worker.py), the browser
 * applies materials and plays motions. Nothing the model writes is executed.
 */

export const STYLES = ["sketch", "real", "clay", "toon", "lowpoly"] as const;
export type Style = (typeof STYLES)[number];

export const STYLE_LABELS: Record<Style, string> = {
  sketch: "Sketch",
  real: "Real",
  clay: "Clay",
  toon: "Toon",
  lowpoly: "Low-poly",
};

/** Geometry treatments Blender applies in the "real" style. */
export const SURFACES = ["as_drawn", "smooth", "bevel", "organic", "foliage"] as const;
export type Surface = (typeof SURFACES)[number];

/** Realistic materials (browser shaders + Blender principled settings). */
export const REAL_MATERIALS = [
  "bark", "leaves", "grass", "wood", "stone", "painted_metal", "brushed_metal", "chrome", "glass",
  "rubber", "plastic", "ceramic", "fabric", "skin", "fur", "water", "emissive",
] as const;
export type RealMaterial = (typeof REAL_MATERIALS)[number];

export const MOTIONS = ["none", "spin", "sway", "flap", "wag", "bob", "pulse"] as const;
export type MotionKind = (typeof MOTIONS)[number];

export const OBJECT_MOTIONS = ["none", "turntable", "fly", "float", "hop", "swim", "drive", "breathe"] as const;
export type ObjectMotion = (typeof OBJECT_MOTIONS)[number];

export const OBJECT_MOTION_LABELS: Record<ObjectMotion, string> = {
  none: "Still",
  turntable: "Turntable",
  fly: "Fly",
  float: "Float",
  hop: "Hop",
  swim: "Swim",
  drive: "Drive",
  breathe: "Breathe",
};

export const PART_MOTION_LABELS: Record<MotionKind, string> = {
  none: "Still",
  spin: "Spin",
  sway: "Sway",
  flap: "Flap",
  wag: "Wag",
  bob: "Bob",
  pulse: "Pulse",
};

/** The person's own motion choices; anything left out follows the AI's pick ("Auto"). */
export interface MotionChoice {
  object?: ObjectMotion;
  /** 0.25..3 for the whole object and all its parts */
  speed?: number;
  parts?: Record<string, Partial<PartMotion>>;
}

/** A part's motion after the person's choices. */
export function effectivePartMotion(look: PartLook | undefined, choice: MotionChoice | undefined, partId: string): PartMotion {
  const base: PartMotion = look?.motion ?? { kind: "none", axis: "z", speed: 1, amount: 1 };
  const m = { ...base, ...(choice?.parts?.[partId] ?? {}) };
  return { ...m, speed: m.speed * (choice?.speed ?? 1) };
}

export function effectiveObjectMotion(look: ObjectLook | null | undefined, choice: MotionChoice | undefined): ObjectMotion {
  return choice?.object ?? look?.motion ?? "none";
}

export interface PartMotion {
  kind: MotionKind;
  /** drawing-frame axis: x right, y up, z toward the viewer */
  axis: "x" | "y" | "z";
  /** 0.2..3, 1 = natural speed */
  speed: number;
  /** 0.2..2, 1 = natural amount */
  amount: number;
}

export interface PartLook {
  surface: Surface;
  material: RealMaterial;
  color: string;
  motion: PartMotion;
}

export interface ObjectLook {
  motion: ObjectMotion;
  parts: Record<string, PartLook>;
}

const HEX = /^#[0-9a-f]{6}$/i;
const pick = <T extends string>(list: readonly T[], v: unknown, f: T): T => (list.includes(v as T) ? (v as T) : f);
const clamp = (v: unknown, lo: number, hi: number, f: number) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : f;
};

/** Only menu values survive; anything else falls back to a safe default. */
export function sanitizeLook(raw: unknown, parts: { id: string; color: string }[]): ObjectLook {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rp = r.parts && typeof r.parts === "object" ? (r.parts as Record<string, unknown>) : {};
  const out: ObjectLook = { motion: pick(OBJECT_MOTIONS, r.motion, "none"), parts: {} };
  for (const p of parts) {
    const v = rp[p.id] && typeof rp[p.id] === "object" ? (rp[p.id] as Record<string, unknown>) : {};
    const m = v.motion && typeof v.motion === "object" ? (v.motion as Record<string, unknown>) : { kind: v.motion };
    out.parts[p.id] = {
      surface: pick(SURFACES, v.surface, "smooth"),
      material: pick(REAL_MATERIALS, v.material, "plastic"),
      color: typeof v.color === "string" && HEX.test(v.color) ? v.color.toLowerCase() : p.color,
      motion: {
        kind: pick(MOTIONS, m.kind, "none"),
        axis: pick(["x", "y", "z"] as const, m.axis, "z"),
        speed: clamp(m.speed, 0.2, 3, 1),
        amount: clamp(m.amount, 0.2, 2, 1),
      },
    };
  }
  return out;
}

/**
 * A part's motion at time t (seconds): a rotation (axis-angle, radians) about
 * the part's own origin (its attachment point), or about its centre for spins,
 * plus a small offset in the part's frame. Pure, so the viewer and the GLB
 * exporter produce the same animation.
 */
export function partMotionAt(m: PartMotion, t: number, phase = 0): { angle: number; axis: "x" | "y" | "z"; aboutCentre: boolean; lift: number; grow: number } {
  const w = m.speed;
  const a = m.amount;
  const s = Math.sin(t * w * Math.PI * 2 * 0.5 + phase);
  switch (m.kind) {
    case "spin":
      return { angle: t * w * Math.PI * 2 * 1.5, axis: m.axis, aboutCentre: true, lift: 0, grow: 1 };
    case "sway":
      return { angle: s * 0.11 * Math.max(a, 0.6), axis: m.axis, aboutCentre: false, lift: 0, grow: 1 };
    case "flap":
      return { angle: Math.sin(t * w * Math.PI * 2 * 1.4 + phase) * 0.45 * a, axis: m.axis, aboutCentre: false, lift: 0, grow: 1 };
    case "wag":
      return { angle: Math.sin(t * w * Math.PI * 2 * 1.2 + phase) * 0.3 * a, axis: m.axis, aboutCentre: false, lift: 0, grow: 1 };
    case "bob":
      return { angle: 0, axis: m.axis, aboutCentre: false, lift: s * 0.03 * a, grow: 1 };
    case "pulse":
      return { angle: 0, axis: m.axis, aboutCentre: true, lift: 0, grow: 1 + (0.5 + 0.5 * s) * 0.08 * a };
    default:
      return { angle: 0, axis: m.axis, aboutCentre: false, lift: 0, grow: 1 };
  }
}

/** Whole-object motion at time t: offset (world units, scaled by object size) and small tilts (radians). */
export function objectMotionAt(kind: ObjectMotion, time: number, size: number, speed = 1): { y: number; roll: number; pitch: number; yaw: number; squash: number } {
  const t = time * speed;
  const s = (f: number, p = 0) => Math.sin(t * Math.PI * 2 * f + p);
  switch (kind) {
    case "turntable":
      return { y: 0, roll: 0, pitch: 0, yaw: t * Math.PI * 2 * 0.12, squash: 1 };
    case "fly":
      return { y: size * (0.35 + 0.05 * s(0.35)), roll: 0.08 * s(0.25), pitch: 0.04 * s(0.35, 1), yaw: 0, squash: 1 };
    case "float":
      return { y: size * 0.04 * s(0.4), roll: 0.05 * s(0.3), pitch: 0.03 * s(0.4, 1), yaw: 0, squash: 1 };
    case "swim":
      return { y: size * 0.05 * s(0.5), roll: 0, pitch: 0.04 * s(0.5, 1), yaw: 0.12 * s(0.8), squash: 1 };
    case "hop": {
      const ph = (t * 0.9) % 1;
      const up = ph < 0.45 ? Math.sin((ph / 0.45) * Math.PI) : 0;
      const squash = ph >= 0.45 && ph < 0.6 ? 1 - 0.08 * Math.sin(((ph - 0.45) / 0.15) * Math.PI) : 1;
      return { y: size * 0.18 * up, roll: 0, pitch: -0.08 * up, yaw: 0, squash };
    }
    case "breathe":
      return { y: 0, roll: 0, pitch: 0, yaw: 0, squash: 1 + 0.025 * s(0.3) };
    case "drive":
      return { y: size * 0.004 * s(6), roll: 0.01 * s(3), pitch: 0, yaw: 0, squash: 1 };
    default:
      return { y: 0, roll: 0, pitch: 0, yaw: 0, squash: 1 };
  }
}

/** A finish picked in the paint menu, as the closest Real material. */
export const FINISH_MATERIAL: Record<string, RealMaterial> = {
  matte: "plastic",
  satin: "plastic",
  glossy: "plastic",
  ceramic: "ceramic",
  metal: "brushed_metal",
  chrome: "chrome",
  glass: "glass",
  wood: "wood",
  rubber: "rubber",
  fabric: "fabric",
  glow: "emissive",
};

/**
 * Painting a part while a look is on: the look's own colour (and, for a picked finish, its
 * material) for those parts follows the paint, so a repaint is visible in every style.
 * `material` restores an exact look material (undo).
 */
export function repaintLook<L extends ObjectLook | null | undefined>(look: L, partIds: string[], change: { color?: string; finish?: string; material?: string }): L {
  if (!look) return look;
  const parts = { ...look.parts };
  for (const id of partIds) {
    const p = parts[id];
    if (!p) continue;
    const material = change.material && (REAL_MATERIALS as readonly string[]).includes(change.material) ? (change.material as RealMaterial) : change.finish ? FINISH_MATERIAL[change.finish] : undefined;
    parts[id] = {
      ...p,
      ...(change.color && HEX.test(change.color) ? { color: change.color.toLowerCase() } : {}),
      ...(material ? { material } : {}),
    };
  }
  return { ...look, parts };
}
