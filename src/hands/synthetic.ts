/**
 * Synthetic hands in 3D, for the ?sim mode and the tests: a hand in a pose, turned to any angle,
 * seen the way the camera sees it (21 points in the picture) and the way MediaPipe measures it (21
 * "world" points in metres). Turning a hand is what fools a 2D pinch reading, so the simulator can
 * now show exactly that.
 *
 * Local units: the author's ECLIPSE upright hand (about 140 units wrist to middle knuckle), x to
 * the right, y down, z away from the camera (negative is toward it).
 */
import { FINGERS, type Pt, type Pt3, type World } from "./geometry.ts";

export type Pose =
  /** open, thumb out, ready to pinch: the default hand */
  | "open"
  /** index finger up, the others curled, thumb folded across them */
  | "point"
  /** thumb tip and index tip pressed together */
  | "pinch"
  /** all fingers curled, thumb across them, its tip by the index fingertip */
  | "fist"
  /** index and middle up (a "two") */
  | "two"
  /** index, middle and ring up (a "three") */
  | "three"
  /** relaxed: the thumb resting along the index finger, not touching its tip */
  | "relaxed";

// the upright open hand, with depth: the thumb sits in front of the palm, fingertips curl a little forward
const BASE: Pt3[] = (
  [
    [0, 150, 0],
    [-46, 118, -10], [-78, 84, -22], [-98, 52, -34], [-112, 24, -44],
    [-40, 20, 0], [-50, -34, -4], [-55, -68, -8], [-58, -98, -12],
    [-8, 10, 0], [-9, -50, -4], [-10, -88, -8], [-10, -122, -12],
    [24, 18, 0], [30, -36, -4], [34, -70, -8], [36, -100, -12],
    [54, 34, 0], [68, -6, -4], [76, -32, -8], [82, -56, -12],
  ] as const
).map(([x, y, z]) => ({ x, y, z }));

const at = (a: Pt3, b: Pt3, k: number, dz = 0): Pt3 => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: a.z + (b.z - a.z) * k + dz });
const P = (h: Pt3[], i: number): Pt3 => h[i]!;

/** Folds finger `f` (1 index .. 4 little) into the palm: forward, then back toward the wrist. */
function curl(h: Pt3[], f: number): void {
  const [mcp, pip, dip, tip] = FINGERS[f]!;
  const base = P(h, mcp),
    wrist = P(h, 0);
  h[pip] = at(base, wrist, -0.16, -30);
  h[dip] = at(base, wrist, 0.06, -38);
  h[tip] = at(base, wrist, 0.24, -22);
}

/** The thumb folded across the curled fingers, its tip in front of the middle and ring knuckles. */
function tuckThumb(h: Pt3[]): void {
  h[3] = at(P(h, 2), P(h, 9), 0.55, -14);
  h[4] = at(P(h, 9), P(h, 13), 0.35, -36);
}

/** A hand in `pose`, local units, with the left hand mirrored (`side` -1). */
export function poseHand(pose: Pose, side: 1 | -1 = 1): World {
  const h = BASE.map((p) => ({ ...p }));
  switch (pose) {
    case "open":
      break;
    case "point":
      for (const f of [2, 3, 4]) curl(h, f);
      tuckThumb(h);
      break;
    case "two":
      for (const f of [3, 4]) curl(h, f);
      tuckThumb(h);
      break;
    case "three":
      curl(h, 4);
      tuckThumb(h);
      break;
    case "pinch":
      // the thumb comes up and the index finger curls down to meet it, in front of the palm
      h[2] = { x: -70, y: 78, z: -22 };
      h[3] = { x: -86, y: 38, z: -34 };
      h[4] = { x: -92, y: -16, z: -40 };
      h[6] = { x: -50, y: -30, z: -14 };
      h[7] = { x: -74, y: -46, z: -30 };
      h[8] = { x: -90, y: -24, z: -40 };
      break;
    case "fist":
      for (const f of [1, 2, 3, 4]) curl(h, f);
      // the thumb lies across the curled index finger, its tip right by the index fingertip
      h[3] = at(P(h, 2), P(h, 6), 0.7, -20);
      h[4] = { x: P(h, 8).x - 6, y: P(h, 8).y - 8, z: P(h, 8).z - 14 };
      break;
    case "relaxed":
      h[3] = { x: -62, y: 0, z: -34 };
      h[4] = { x: -64, y: -42, z: -40 };
      break;
  }
  return side === 1 ? h : h.map((p) => ({ ...p, x: -p.x }));
}

/** Blends two poses (0 = a, 1 = b), joint by joint. */
export function blendPose(a: World, b: World, k: number): World {
  return a.map((p, i) => at(p, b[i] ?? p, k));
}

/** Turns a hand: `yaw` about the vertical axis, then `pitch` about the horizontal one (degrees). */
export function turnHand(h: World, yaw = 0, pitch = 0): World {
  const cy = Math.cos((yaw * Math.PI) / 180),
    sy = Math.sin((yaw * Math.PI) / 180),
    cp = Math.cos((pitch * Math.PI) / 180),
    sp = Math.sin((pitch * Math.PI) / 180);
  return h.map(({ x, y, z }) => {
    const x1 = x * cy + z * sy,
      z1 = -x * sy + z * cy;
    return { x: x1, y: y * cp - z1 * sp, z: y * sp + z1 * cp };
  });
}

/** Metres per local unit: about 8.5 cm from the wrist to the middle knuckle. */
export const METRES = 0.085 / 140;

/**
 * What the camera and MediaPipe report for a hand: `image`, its 21 points in the picture (local
 * units times `size`, about the origin; place it by adding a position), and `world`, the same hand
 * in metres about its centre.
 */
export function seen(h: World, size = 1): { image: Pt[]; world: World } {
  return {
    image: h.map((p) => ({ x: p.x * size, y: p.y * size })),
    world: h.map((p) => ({ x: p.x * METRES, y: p.y * METRES, z: p.z * METRES })),
  };
}

// ------------------------------------------------------------------ jointed hands

/** One finger's joints, in degrees: bent at the knuckle, the middle joint and the end joint; `spread` sideways (toward the little finger is positive). */
export interface FingerJoints {
  mcp: number;
  pip: number;
  dip: number;
  spread?: number;
}

/**
 * A hand built from joint angles, for testing the readings against the many ways real people hold
 * the same sign: fingers loosely or tightly curled, the thumb across them, on the side of the middle
 * finger or holding the ring finger down. Unlike `poseHand`, the thumb's base (landmark 2) moves
 * with the thumb, as it does on a real hand and in MediaPipe's landmarks. Real proportions: the
 * thumb reaches about two thirds of the way from the wrist to the middle knuckle.
 */
export interface HandJoints {
  /** index, middle, ring, little */
  fingers: readonly [FingerJoints, FingerJoints, FingerJoints, FingerJoints];
  /** the thumb's knuckle (landmark 2) and tip (4), local units */
  thumb: { mcp: Pt3; tip: Pt3 };
}

const THUMB_LEN: readonly [number, number] = [52, 42];
const rad = (d: number) => (d * Math.PI) / 180;
const sub3 = (a: Pt3, b: Pt3): Pt3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const add3 = (a: Pt3, b: Pt3, k = 1): Pt3 => ({ x: a.x + b.x * k, y: a.y + b.y * k, z: a.z + b.z * k });
const dot3 = (a: Pt3, b: Pt3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const len3 = (a: Pt3): number => Math.hypot(a.x, a.y, a.z);
const unit3 = (a: Pt3): Pt3 => {
  const l = len3(a) || 1;
  return { x: a.x / l, y: a.y / l, z: a.z / l };
};

/** A right hand (side 1) from joint angles, local units, palm toward the camera (bent fingers come toward it). */
export function jointedHand(j: HandJoints, side: 1 | -1 = 1): World {
  const h = BASE.map((p) => ({ ...p }));
  const toward: Pt3 = { x: 0, y: 0, z: -1 };
  for (let f = 1; f <= 4; f++) {
    const [mcp, pip, dip, tip] = FINGERS[f]!;
    const a = j.fingers[f - 1]!;
    const lens = [len3(sub3(P(BASE, pip), P(BASE, mcp))), len3(sub3(P(BASE, dip), P(BASE, pip))), len3(sub3(P(BASE, tip), P(BASE, dip)))];
    const flat = sub3(P(BASE, pip), P(BASE, mcp));
    const s = rad(a.spread ?? 0);
    const d0 = unit3({ x: flat.x * Math.cos(s) - flat.y * Math.sin(s), y: flat.x * Math.sin(s) + flat.y * Math.cos(s), z: 0 });
    const dir = (deg: number): Pt3 => add3({ x: d0.x * Math.cos(rad(deg)), y: d0.y * Math.cos(rad(deg)), z: 0 }, toward, Math.sin(rad(deg)));
    h[pip] = add3(P(h, mcp), dir(a.mcp), lens[0]!);
    h[dip] = add3(P(h, pip), dir(a.mcp + a.pip), lens[1]!);
    h[tip] = add3(P(h, dip), dir(a.mcp + a.pip + a.dip), lens[2]!);
  }
  // the thumb: its knuckle and tip where given, the joint between them bowed out toward the camera
  const m = j.thumb.mcp,
    t = j.thumb.tip;
  h[2] = { ...m };
  h[4] = { ...t };
  const [l1, l2] = THUMB_LEN;
  const span = sub3(t, m),
    d = Math.min(len3(span), l1 + l2 - 1e-6);
  const along = (d * d + l1 * l1 - l2 * l2) / (2 * d);
  const off = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  const u = unit3(span);
  const bow = unit3(sub3({ x: -0.3, y: 0, z: -1 }, { x: u.x * dot3(u, { x: -0.3, y: 0, z: -1 }), y: u.y * dot3(u, { x: -0.3, y: 0, z: -1 }), z: u.z * dot3(u, { x: -0.3, y: 0, z: -1 }) }));
  h[3] = add3(add3(m, u, along), bow, off);
  return side === 1 ? h : h.map((p) => ({ ...p, x: -p.x }));
}
