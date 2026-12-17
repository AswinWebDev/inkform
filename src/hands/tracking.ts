/**
 * Steady, responsive hands. Pure: landmarks and times in, landmarks out; nothing here sees a
 * camera frame. Works in camera units (the mirrored picture scaled to CAM_W across), so the
 * filter's tuning holds whatever the window size.
 * Adapted from the author's own ECLIPSE (src/input/tracking.ts, MIT).
 *
 * HandFilter is a One Euro filter (Casiez, Roussel and Vogel, CHI 2012): a still hand is
 * smoothed hard so it does not tremble, a moving one barely at all so it does not lag. All 21
 * landmarks share one cutoff, set by the palm's speed, so the hand keeps its shape.
 */
import { clamp, handScale, palmCenter, type Landmarks, type Pt, type World } from "./geometry.ts";

/** Camera units across the picture (ECLIPSE's tuning was made in a 1600-unit-wide stage). */
export const CAM_W = 1600;

/** Filter tuning; speeds are camera units per second. */
export const FILTER = {
  /** How smooth a still hand is: lower is steadier and slower to follow. */
  minCutoff: 1.4,
  /** How quickly smoothing falls away as the hand speeds up. */
  beta: 0.02,
  /** Smoothing of the speed estimate itself. */
  dCutoff: 1.0,
  /** Smoothing of the velocity used to predict between camera frames (faster, so a stop does not overshoot). */
  predictCutoff: 4.0,
  /** The 3D points move at least this share of the way to each new detection. */
  worldMinAlpha: 0.55,
} as const;

const alpha = (cutoff: number, dt: number): number => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));

export class HandFilter {
  lm: Landmarks | null = null;
  /** the hand in 3D (metres), smoothed by the same amount as the picture's points */
  world: World | null = null;
  /** Filtered palm velocity (units per second): `speed` sets the cutoff, the faster `velocity` predicts. */
  speed: Pt = { x: 0, y: 0 };
  velocity: Pt = { x: 0, y: 0 };
  private t = 0;

  filter(raw: Landmarks, now: number, world?: World | null): Landmarks {
    if (!this.lm) {
      this.lm = raw.map((p) => ({ ...p }));
      this.world = world ? world.map((p) => ({ ...p })) : null;
      this.t = now;
      return this.lm;
    }
    const dt = clamp((now - this.t) / 1000, 0.004, 0.25);
    this.t = now;
    const c0 = palmCenter(this.lm),
      c1 = palmCenter(raw);
    const vx = (c1.x - c0.x) / dt,
      vy = (c1.y - c0.y) / dt;
    const ad = alpha(FILTER.dCutoff, dt),
      ap = alpha(FILTER.predictCutoff, dt);
    this.speed = { x: this.speed.x + (vx - this.speed.x) * ad, y: this.speed.y + (vy - this.speed.y) * ad };
    this.velocity = { x: this.velocity.x + (vx - this.velocity.x) * ap, y: this.velocity.y + (vy - this.velocity.y) * ap };
    const a = alpha(FILTER.minCutoff + FILTER.beta * Math.hypot(this.speed.x, this.speed.y), dt);
    const prev = this.lm;
    this.lm = raw.map((p, i) => {
      const q = prev[i] ?? p;
      return { x: q.x + (p.x - q.x) * a, y: q.y + (p.y - q.y) * a };
    });
    // the 3D points only feed the pinch and finger-count readings, which wait out flicker themselves
    // (gestures.ts): smoothed less, so fingers closing on a still hand are read without lag
    const pw = this.world,
      aw = Math.max(a, FILTER.worldMinAlpha);
    this.world = !world
      ? null
      : !pw
        ? world.map((p) => ({ ...p }))
        : world.map((p, i) => {
            const q = pw[i] ?? p;
            return { x: q.x + (p.x - q.x) * aw, y: q.y + (p.y - q.y) * aw, z: q.z + (p.z - q.z) * aw };
          });
    return this.lm;
  }
}

/** Between camera frames, and through a short dropout, a hand keeps moving the way it was going. */
export const GLIDE = {
  /** Predicted forward by at most this long after its last detection while tracking is fine (ms). */
  predictMs: 34,
  /** Through a dropout it glides on, slowing, for at most this long; then it holds still (ms). */
  coastMs: 120,
  /** And never further than this many hand lengths: a short way between frames, further through a dropout. */
  maxPredict: 0.3,
  maxHands: 0.6,
} as const;

/** Where a hand should be shown `ms` after its last detection, given its velocity (units per second). */
export function glide(hand: Landmarks, velocity: Pt, ms: number, coasting: boolean): Landmarks {
  const limit = coasting ? GLIDE.coastMs : GLIDE.predictMs;
  const t = clamp(ms, 0, limit) / 1000;
  // a coasting hand slows down: the distance it covers flattens out instead of running away
  const k = coasting ? (1 - Math.exp(-t / 0.08)) * 0.08 : t;
  let dx = velocity.x * k,
    dy = velocity.y * k;
  const cap = handScale(hand) * (coasting ? GLIDE.maxHands : GLIDE.maxPredict),
    d = Math.hypot(dx, dy);
  if (d > cap) {
    dx *= cap / d;
    dy *= cap / d;
  }
  if (!dx && !dy) return hand;
  return hand.map((p) => ({ x: p.x + dx, y: p.y + dy }));
}
