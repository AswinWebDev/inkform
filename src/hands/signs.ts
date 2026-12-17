/**
 * Finger signs: hold up fingers to pick a tool (one for the pen, two for the eraser, ...). Pure:
 * counts in, at most one tool change out. Counting follows the author's own ECLIPSE (MIT): a finger
 * is up when its tip is clearly farther from the wrist than its middle joint; here in 3D when the
 * tracker gives it, so a hand turned to the camera counts the same.
 *
 * Pointing with one finger is also how the cursor is aimed, so a sign must be meant:
 * - the thumb is folded in, as when counting on your fingers; a hand aiming to pinch holds its
 *   thumb out, ready, and is never read as a sign;
 * - it is held, with the hand still, for `holdMs` (longer over the drawing, shorter for the second
 *   hand while the other one draws), and a chip by the hand fills meanwhile, so a change is seen coming;
 * - it acts only when it would change the tool;
 * - the pose a hand is holding when it presses something, or comes out of a pinch with, is "spent":
 *   it does nothing until the hand shows a different count;
 * - nothing is read while pinching or just after, or while the fingertip is pressing a button.
 */
import { dist, dist3, FINGERS, handScale, handScale3, lm, w3, type Landmarks, type World } from "./geometry.ts";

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
  /** Thumb tip this far (hand scales) from the index tip: not pinching nor about to. */
  openGap: 0.6,
  /** Nothing is read this long after a pinch opens (the hand is still unfolding) (ms). */
  afterPinchMs: 400,
  /** The thumb is out when its tip is this far (hand scales) from the index knuckle (and away from the little finger). */
  thumbOut: 0.42,
  /** A hand's count changes only once the new count has held this long (ms): a one-frame miscount changes nothing. */
  changeMs: 200,
} as const;

/**
 * Whether the thumb is folded in (across the palm or the curled fingers), as when showing a count;
 * out, it is ready to pinch. Out: its tip is clear of the index knuckle and farther from the little
 * finger's knuckle than the thumb's own base is (ECLIPSE's test, here in 3D when there is 3D).
 */
export function thumbTucked(hand: Landmarks, world?: World | null): boolean {
  if (world && world.length >= 21) {
    const out = dist3(w3(world, 4), w3(world, 5)) > SIGN.thumbOut * handScale3(world) && dist3(w3(world, 4), w3(world, 17)) > dist3(w3(world, 2), w3(world, 17));
    return !out;
  }
  const out = dist(lm(hand, 4), lm(hand, 5)) > SIGN.thumbOut * handScale(hand) && dist(lm(hand, 4), lm(hand, 17)) > dist(lm(hand, 2), lm(hand, 17));
  return !out;
}

/** How many fingers (index to little; the thumb is not counted) are up: 0 a fist .. 4 an open hand. */
export function fingersUp(hand: Landmarks, world?: World | null): number {
  let n = 0;
  for (let f = 1; f <= 4; f++) {
    const [, pip, , tip] = FINGERS[f]!;
    const up = world && world.length >= 21 ? dist3(w3(world, 0), w3(world, tip)) > dist3(w3(world, 0), w3(world, pip)) * SIGN.extend : dist(lm(hand, 0), lm(hand, tip)) > dist(lm(hand, 0), lm(hand, pip)) * SIGN.extend;
    if (up) n++;
  }
  return n;
}

export interface SignIn {
  id: number;
  count: number;
  /** may this hand sign right now (open, still, not pressing, not just after a pinch) */
  eligible: boolean;
  /** how long it must hold (ms) */
  holdMs: number;
}

export interface SignShown {
  id: number;
  count: number;
  /** 0..1 toward acting */
  k: number;
}

export class SignReader {
  /**
   * Per hand: the count it shows (steady, after `changeMs`), since when it has been held eligibly,
   * whether it is spent, and a different count it may be changing to.
   */
  private held = new Map<number, { count: number; since: number; spent: boolean; next: number | null; nextSince: number }>();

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
      let s = this.held.get(h.id);
      if (!s) {
        s = { count: h.count, since: now, spent: false, next: null, nextSince: now };
        this.held.set(h.id, s);
      }
      // a new count, once it has held (eligible or not: a hand that opens out of a spent pose and
      // comes back to it is showing it again), is a new sign, timed from when it first appeared
      if (h.count === s.count) s.next = null;
      else if (s.next !== h.count) {
        s.next = h.count;
        s.nextSince = now;
      } else if (now - s.nextSince >= SIGN.changeMs) {
        s.count = h.count;
        s.since = s.nextSince;
        s.spent = false;
        s.next = null;
      }
      // an ineligible moment (pinching, moving, pressing) pauses the count; it does not forget what was spent
      if (!h.eligible) {
        s.since = now;
        continue;
      }
      if (s.next !== null || s.spent || !wanted(s.count)) continue;
      const k = Math.min(1, Math.max(0, now - s.since) / h.holdMs);
      shown.push({ id: h.id, count: s.count, k });
      if (k >= 1 && !fired) {
        fired = { id: h.id, count: s.count };
        s.spent = true;
      }
    }
    return { shown, fired };
  }

  /** This hand pressed something: the count it shows now is spent until it shows another. */
  spend(id: number, count: number): void {
    this.held.set(id, { count, since: 0, spent: true, next: null, nextSince: 0 });
  }

  reset(): void {
    this.held.clear();
  }
}
