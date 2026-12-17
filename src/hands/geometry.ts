/**
 * A hand as 21 landmarks (MediaPipe's order: 0 wrist, 1–4 thumb, 5–8 index, 9–12 middle,
 * 13–16 ring, 17–20 little finger). Pure geometry, shared by tracking, gestures, drawing and
 * the synthetic hands that tests and the ?sim mode feed through the same path.
 * Adapted from the author's own ECLIPSE (src/input/handGeometry.ts, MIT).
 */
export interface Pt {
  x: number;
  y: number;
}
export type Landmarks = Pt[];

export const FINGERS: readonly (readonly [number, number, number, number])[] = [
  [1, 2, 3, 4],
  [5, 6, 7, 8],
  [9, 10, 11, 12],
  [13, 14, 15, 16],
  [17, 18, 19, 20],
];
export const PALM: readonly number[] = [0, 1, 5, 9, 13, 17];
export const TIP = 8;
export const THUMB_TIP = 4;

export const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);
export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
export const lm = (hand: Landmarks, i: number): Pt => hand[i] ?? { x: 0, y: 0 };

/** Wrist to middle knuckle: the unit every gesture threshold is measured in, near or far from the camera. */
export function handScale(hand: Landmarks): number {
  return Math.max(1e-3, dist(lm(hand, 0), lm(hand, 9)));
}

export function palmCenter(hand: Landmarks): Pt {
  let x = 0,
    y = 0;
  for (const i of [0, 5, 9, 13, 17]) {
    x += lm(hand, i).x;
    y += lm(hand, i).y;
  }
  return { x: x / 5, y: y / 5 };
}

/**
 * A landmark in 3D: MediaPipe's "world" landmarks, in metres about the hand's centre. Distances
 * between them do not change when the hand turns, which the picture's 2D distances do.
 */
export interface Pt3 {
  x: number;
  y: number;
  z: number;
}
export type World = Pt3[];

export const dist3 = (a: Pt3, b: Pt3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
export const w3 = (hand: World, i: number): Pt3 => hand[i] ?? { x: 0, y: 0, z: 0 };

/** Wrist to middle knuckle in 3D: the same length at any angle to the camera. */
export function handScale3(hand: World): number {
  return Math.max(1e-6, dist3(w3(hand, 0), w3(hand, 9)));
}

// An upright open hand facing the viewer (palm toward the camera, as seen in the mirrored picture).
const UPRIGHT: Pt[] = [
  { x: 0, y: 150 },
  { x: -46, y: 118 }, { x: -78, y: 84 }, { x: -98, y: 52 }, { x: -112, y: 24 },
  { x: -40, y: 20 }, { x: -50, y: -34 }, { x: -55, y: -68 }, { x: -58, y: -98 },
  { x: -8, y: 10 }, { x: -9, y: -50 }, { x: -10, y: -88 }, { x: -10, y: -122 },
  { x: 24, y: 18 }, { x: 30, y: -36 }, { x: 34, y: -70 }, { x: 36, y: -100 },
  { x: 54, y: 34 }, { x: 68, y: -6 }, { x: 76, y: -32 }, { x: 82, y: -56 },
];

/** Upright open hand centred on its palm. `side` mirrors it (left or right hand). Size 1 ≈ 140 units wrist to knuckle. */
export function uprightHand(x: number, y: number, side: 1 | -1 = 1, size = 1): Landmarks {
  return UPRIGHT.map((p) => ({ x: x + p.x * size * side, y: y + (p.y - 70) * size }));
}

const at = (a: Pt, b: Pt, k: number): Pt => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });

/**
 * A pointing hand: index finger up, the others curled, the thumb folded across them, placed so the
 * index fingertip is at (x, y). What a person holds up to press a button by holding still.
 */
export function pointHand(x: number, y: number, side: 1 | -1 = 1, size = 1): Landmarks {
  const h = uprightHand(0, 0, side, size);
  const wrist = lm(h, 0);
  for (let f = 2; f <= 4; f++) {
    const [mcp, pip, dip, tip] = FINGERS[f]!;
    const base = lm(h, mcp);
    h[pip] = at(base, wrist, -0.16);
    h[dip] = at(base, wrist, 0.06);
    h[tip] = at(base, wrist, 0.24);
  }
  h[3] = at(lm(h, 2), lm(h, 9), 0.55);
  h[4] = at(lm(h, 9), lm(h, 13), 0.35);
  const tip = lm(h, TIP);
  return h.map((p) => ({ x: p.x - tip.x + x, y: p.y - tip.y + y }));
}

/**
 * A hand pinching (thumb tip and index tip pressed together, other fingers open) or open and
 * about to pinch, placed so the point between the thumb tip and the index tip is at (x, y).
 */
export function pinchHand(x: number, y: number, closed: boolean, side: 1 | -1 = 1, size = 1): Landmarks {
  const local = UPRIGHT.map((p) => ({ x: p.x, y: p.y - 70 }));
  if (closed) {
    // the thumb comes up and the index finger curls down to meet it
    local[2] = { x: -70, y: 8 };
    local[3] = { x: -86, y: -32 };
    local[4] = { x: -92, y: -86 };
    local[6] = { x: -50, y: -100 };
    local[7] = { x: -74, y: -116 };
    local[8] = { x: -90, y: -94 };
  }
  const t = lm(local, 4),
    i = lm(local, 8);
  const mx = (t.x + i.x) / 2,
    my = (t.y + i.y) / 2;
  return local.map((p) => ({ x: x + (p.x - mx) * size * side, y: y + (p.y - my) * size }));
}
