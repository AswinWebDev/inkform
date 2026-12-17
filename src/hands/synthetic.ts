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
