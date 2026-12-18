/**
 * Finger signs: hold up fingers to pick a tool (one for the pen, two for the eraser, ...). Pure:
 * readings in, at most one tool change out. Counting follows the author's own ECLIPSE (MIT): a finger
 * is up when its tip is clearly farther from the wrist than its middle joint; here in 3D when the
 * tracker gives it, so a hand turned to the camera counts the same.
 *
 * Pointing with one finger is also how the cursor is aimed, so a sign must be meant:
 * - the thumb is folded in, as when counting on your fingers: across the curled fingers, against the
 *   side of the middle finger or holding the ring finger down. A hand aiming to pinch holds its
 *   thumb out beside the index finger, ready, and is never read as a sign;
 * - it is held, with the hand still, for `holdMs` (longer over the drawing, shorter for the second
 *   hand while the other one draws), and a chip by the hand fills meanwhile, so a change is seen
 *   coming. A camera misreads a few frames now and then (the thumb, the stillness): a lapse shorter
 *   than `graceMs` keeps the hold going; only a longer one starts it over;
 * - it acts only when it would change the tool;
 * - the pose a hand is holding when it presses something, or opens a pinch into (the same fingers
 *   it pinched with), is "spent": it does nothing until the hand shows a different count or moves
 *   well away;
 * - nothing is read while pinching or just after, or while the fingertip is pressing a button.
 */
import { dist, dist3, FINGERS, handScale, handScale3, lm, w3, type Landmarks, type Pt, type Pt3, type World } from "./geometry.ts";

export const SIGN = {
  /** A finger is up when its tip is this many times farther from the wrist than its middle joint. */
  extend: 1.12,
  /** One hand: a count is acted on after it has been held still this long (ms)... */
  holdMs: 700,
  /** ...this much longer with the hand over the drawing (where pointing is aiming)... */
  overDrawing: 1.6,
  /** ...and the second hand, while the other one draws, signs faster (ms). */
  otherHandMs: 450,
  /** "Still": the palm moving less than this many hand lengths a second. */
  stillPerSec: 1.6,
  /** Thumb tip this far (hand scales) from the index tip: not pinching nor about to (a pinch opens above 0.5). */
  openGap: 0.5,
  /** Nothing is read this long after a pinch opens (the hand is still unfolding) (ms). */
  afterPinchMs: 400,
  /**
   * The thumb is folded in when its tip has crossed the index finger toward the little finger, by
   * `thumbAcross` of the knuckles' width (0: in line with the index knuckle; a little short of it
   * still counts), and it counts as further across the lower it sits: `thumbLowGain` for each hand
   * scale below `thumbLow` (heights from the wrist toward the middle knuckle, which is at 1). Low by
   * the knuckles, a thumb lies on the curled fingers; high beside the index finger, it is ready to pinch.
   */
  thumbAcross: -0.1,
  thumbLow: 1.15,
  thumbLowGain: 0.5,
  /** A hand's count changes only once the new count has held this long (ms): a one-frame miscount changes nothing. */
  changeMs: 200,
  /** A hand that stops reading as a sign for less than this keeps its hold (ms). */
  graceMs: 250,
  /** A spent pose may sign again once the palm is this many hand scales from where it was spent. */
  leaveSpent: 1.5,
} as const;

const sub = (a: Pt3, b: Pt3): Pt3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a: Pt3, b: Pt3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const norm = (a: Pt3): number => Math.hypot(a.x, a.y, a.z);

/**
 * How far the thumb is folded in, in the palm's own frame (so the same at any angle in 3D): how far
 * its tip has crossed from the index knuckle toward the little finger's (as a share of the knuckles'
 * width), plus a bonus for sitting low (`thumbLowGain` per hand scale below `thumbLow`). At least
 * `SIGN.thumbAcross` is folded in. -Infinity when the picture shows the hand edge-on and cannot tell.
 */
export function thumbIn(hand: Landmarks, world?: World | null): number {
  const in3d = !!world && world.length >= 21;
  const p = (i: number): Pt3 => (in3d ? w3(world!, i) : { ...lm(hand, i), z: 0 });
  const wrist = p(0);
  const up = sub(p(9), wrist);
  const s = norm(up);
  if (s < 1e-9) return -Infinity;
  const u = { x: up.x / s, y: up.y / s, z: up.z / s };
  // across the knuckles, square to the wrist-to-knuckle line
  const k = sub(p(17), p(5));
  const ku = dot(k, u);
  const across = { x: k.x - u.x * ku, y: k.y - u.y * ku, z: k.z - u.z * ku };
  const w = norm(across);
  if (w < 0.2 * s) return -Infinity;
  const tip = p(4);
  const lateral = dot(sub(tip, p(5)), across) / (w * w);
  const height = dot(sub(tip, wrist), u) / s;
  return lateral + SIGN.thumbLowGain * (SIGN.thumbLow - height);
}

/**
 * Whether the thumb is folded in (across the curled fingers, against the side of the middle finger
 * or holding the ring finger down), as when showing a count; out beside the index finger, it is
 * ready to pinch.
 */
export function thumbTucked(hand: Landmarks, world?: World | null): boolean {
  return thumbIn(hand, world) >= SIGN.thumbAcross;
}

/** Which fingers (index to little; not the thumb) are up, as bits: 1 index, 2 middle, 4 ring, 8 little. */
export function fingerMask(hand: Landmarks, world?: World | null): number {
  const in3d = !!world && world.length >= 21;
  let m = 0;
  for (let f = 1; f <= 4; f++) {
    const [, pip, , tip] = FINGERS[f]!;
    const up = in3d ? dist3(w3(world!, 0), w3(world!, tip)) > dist3(w3(world!, 0), w3(world!, pip)) * SIGN.extend : dist(lm(hand, 0), lm(hand, tip)) > dist(lm(hand, 0), lm(hand, pip)) * SIGN.extend;
    if (up) m |= 1 << (f - 1);
  }
  return m;
}

/** How many fingers a fingerMask has up. */
export const countOf = (mask: number): number => (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1) + ((mask >> 3) & 1);

/** How many fingers (index to little; the thumb is not counted) are up: 0 a fist .. 4 an open hand. */
export function fingersUp(hand: Landmarks, world?: World | null): number {
  return countOf(fingerMask(hand, world));
}

/** The fingers other than the index (which a pinch curls and opening straightens). */
const OTHERS = ~1 & 15;

export interface SignIn {
  id: number;
  count: number;
  /** the fingers up (fingerMask): a hand opening out of a pinch shows the other fingers it pinched with */
  mask?: number;
  /** cannot sign now, whatever it shows: pinching or just after, pressing, zooming, on a button */
  blocked: boolean;
  /** reads as a sign this frame: thumb folded in, clear of the index tip, hand still */
  ready: boolean;
  /** how long it must hold (ms) */
  holdMs: number;
  /** palm centre and hand scale (pixels): a spent pose signs again once the hand has moved well away */
  at?: Pt;
  scale?: number;
}

export interface SignShown {
  id: number;
  count: number;
  /** 0..1 toward acting */
  k: number;
}

interface Held {
  /** the count it shows (steady, after `changeMs`) */
  count: number;
  /** since when it has been held */
  since: number;
  /** last time it read as a sign (a shorter lapse than graceMs keeps the hold) */
  readyAt: number;
  spent: boolean;
  /** where the palm was when it was spent */
  spentAt: Pt | null;
  /** a different count it may be changing to, since when */
  next: number | null;
  nextSince: number;
  /**
   * The other fingers it pinched with, held steadily through the pinch (until its first pose after
   * the pinch is read); a different set while still pinching, and since when (letting go, the hand is
   * already forming its next pose before the pinch reads open; that is not what it pinched with).
   */
  pinch: number | null;
  pinchNext: number | null;
  pinchSince: number;
  /** when it was last seen pinching */
  pinchLast: number;
}

export class SignReader {
  private held = new Map<number, Held>();

  private state(id: number, count: number, now: number): Held {
    let s = this.held.get(id);
    if (!s) {
      s = { count, since: now, readyAt: -Infinity, spent: false, spentAt: null, next: null, nextSince: now, pinch: null, pinchNext: null, pinchSince: now, pinchLast: -Infinity };
      this.held.set(id, s);
    }
    return s;
  }

  /**
   * `wanted(count)`: whether this count would change anything now (it names a tool other than the
   * current one). Returns what each hand is showing, and the sign to act on, if one completed.
   */
  update(hands: readonly SignIn[], now: number, wanted: (count: number) => boolean): { shown: SignShown[]; fired: { id: number; count: number } | null } {
    const shown: SignShown[] = [];
    let fired: { id: number; count: number } | null = null;
    const ids = new Set(hands.map((h) => h.id));
    for (const id of [...this.held.keys()]) if (!ids.has(id)) this.held.delete(id);
    for (const h of hands) {
      const s = this.state(h.id, h.count, now);
      // a new count, once it has held (blocked or not: a hand that opens out of a spent pose and
      // comes back to it is showing it again), is a new sign, timed from when it first appeared
      if (h.count === s.count) s.next = null;
      else if (s.next !== h.count) {
        s.next = h.count;
        s.nextSince = now;
      } else if (now - s.nextSince >= SIGN.changeMs) {
        s.count = h.count;
        s.since = s.nextSince;
        s.spent = false;
        s.spentAt = null;
        s.next = null;
      }
      // pinching, pressing, on a button: the hold starts over; what was spent stays spent
      if (h.blocked) {
        s.since = now;
        s.readyAt = -Infinity;
        continue;
      }
      // the first steady pose out of a pinch: the same other fingers it pinched with is the hand opening, not a sign
      if (s.pinch !== null && s.next === null) {
        if (h.mask !== undefined && (h.mask & OTHERS) === s.pinch) this.spendHeld(s, s.count, h.at);
        s.pinch = null;
      }
      if (h.ready) s.readyAt = now;
      else if (now - s.readyAt > SIGN.graceMs) {
        // moving, or the thumb out, for longer than a misread frame or two: the hold starts over
        s.since = now;
        continue;
      }
      // a spent pose is forgiven once the hand has moved well away from where it was spent
      if (s.spent && s.spentAt && h.at && h.scale && dist(h.at, s.spentAt) > SIGN.leaveSpent * h.scale) {
        s.spent = false;
        s.spentAt = null;
        s.since = now;
      }
      if (s.next !== null || s.spent || !wanted(s.count)) continue;
      const k = Math.min(1, Math.max(0, now - s.since) / h.holdMs);
      shown.push({ id: h.id, count: s.count, k });
      if (k >= 1 && h.ready && !fired) {
        fired = { id: h.id, count: s.count };
        this.spendHeld(s, s.count, h.at);
      }
    }
    return { shown, fired };
  }

  private spendHeld(s: Held, count: number, at?: Pt): void {
    s.count = count;
    s.spent = true;
    s.spentAt = at ? { ...at } : null;
    s.next = null;
  }

  /** This hand pressed something: the count it shows now is spent until it shows another or moves well away from `at`. */
  spend(id: number, count: number, at?: Pt, now = 0): void {
    const s = this.state(id, count, now);
    this.spendHeld(s, count, at);
    s.since = now;
  }

  /**
   * This hand is pinching (each frame) with these fingers up (fingerMask): the pose it opens into, if
   * it shows the same other fingers as it held steadily while pinching, is spent.
   */
  pinched(id: number, mask: number, now: number): void {
    const s = this.state(id, -1, now);
    const others = mask & OTHERS;
    if (now - s.pinchLast > 2 * SIGN.changeMs) {
      // a new pinch
      s.pinch = others;
      s.pinchNext = null;
    } else if (others === s.pinch) s.pinchNext = null;
    else if (others !== s.pinchNext) {
      s.pinchNext = others;
      s.pinchSince = now;
    } else if (now - s.pinchSince >= SIGN.changeMs) {
      s.pinch = others;
      s.pinchNext = null;
    }
    s.pinchLast = now;
  }

  /** Whether this hand's current pose is spent (for the ?handsdebug readout). */
  isSpent(id: number): boolean {
    return this.held.get(id)?.spent ?? false;
  }

  reset(): void {
    this.held.clear();
  }
}
