/**
 * Reading gestures from hands. Pure functions and small state machines with hysteresis; every
 * threshold is measured in hand scales (wrist to middle knuckle), never pixels, so it works near
 * and far from the camera. Pinch thresholds come from the author's own ECLIPSE (MIT), tuned on
 * real hands there.
 *
 * Pinches are read in 3D (MediaPipe's world landmarks, in metres). In the picture, a hand turned to
 * the camera hides one fingertip behind the other, and its own length foreshortens: a relaxed hand
 * read as pinching at 38 of 285 angles tried in 2D, and at none in 3D (see tests/hands.test.ts).
 */
import { clamp, dist, dist3, handScale, handScale3, lm, THUMB_TIP, TIP, w3, type Landmarks, type Pt, type World } from "./geometry.ts";

export const PINCH = {
  /** Thumb tip and index tip closer than this (hand scales) close the pinch... */
  close: 0.33,
  /** ...and farther apart than this open it again, so a held pinch never flickers. */
  open: 0.5,
  /** With the fingers at least this far apart, the cursor is the index fingertip itself. */
  apart: 0.8,
  /**
   * A pinch reaches out: its index fingertip is at least this many times farther from the wrist
   * than the index knuckle (about 1.4). A fist curls it in (about 0.8), with the thumb lying right by
   * it, and is not a pinch.
   */
  minReach: 1.15,
  /** The fingers must read as closed this long before the pinch closes (ms): a glimpse is not a pinch... */
  closeMs: 60,
  /** ...and as open this long before it opens, so a flicker never lifts the pen mid-stroke (ms). */
  openMs: 90,
} as const;

/** How far apart the thumb tip and the index tip are in the picture, in hand scales (when there is no 3D). */
export const pinchGap = (hand: Landmarks): number => dist(lm(hand, THUMB_TIP), lm(hand, TIP)) / handScale(hand);

/** How far apart the thumb tip and the index tip really are (3D), in hand scales: the same at any angle. */
export const pinchGap3 = (w: World): number => dist3(w3(w, THUMB_TIP), w3(w, TIP)) / handScale3(w);

/** Index fingertip to wrist over index knuckle to wrist, in 3D: about 1.4 in a pinch, about 0.8 in a fist. */
export const indexReach3 = (w: World): number => dist3(w3(w, 0), w3(w, TIP)) / Math.max(1e-6, dist3(w3(w, 0), w3(w, 5)));

/** Where a pinch holds what it holds: between the thumb tip and the index tip. */
export function pinchPoint(hand: Landmarks): Pt {
  const a = lm(hand, THUMB_TIP),
    b = lm(hand, TIP);
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * The cursor: the index fingertip while the hand points, sliding to the pinch point as the thumb
 * comes in, so the pen lands exactly where the dot was when the pinch closes.
 */
export function cursorPoint(hand: Landmarks, closed: boolean, gap: number = pinchGap(hand)): Pt {
  const p = pinchPoint(hand);
  if (closed) return p;
  const tip = lm(hand, TIP);
  const t = clamp((PINCH.apart - gap) / (PINCH.apart - PINCH.close), 0, 1);
  return { x: tip.x + (p.x - tip.x) * t, y: tip.y + (p.y - tip.y) * t };
}

/** The index knuckle: moves with the hand and the wrist, not with the finger curling or straightening. */
export const KNUCKLE = 5;

/**
 * Where each hand's pen is. Open: the cursor above. Closed: the index knuckle plus the offset the
 * pen had from it when the pinch closed. Squeezing harder, or starting to let go, curls and
 * straightens the fingers but leaves the knuckle where it is, so the pen stays put; moving the hand
 * moves it. Following the fingertips instead hooks every stroke at both ends.
 */
export class PinchCursor {
  private offset = new Map<number, Pt>();

  /** `gap`: the pinch reading (3D when there is one), which sets how far the dot has slid toward the thumb. */
  update(id: number, hand: Landmarks, closed: boolean, gap?: number): Pt {
    const tip = lm(hand, KNUCKLE);
    if (!closed) {
      this.offset.delete(id);
      return cursorPoint(hand, false, gap);
    }
    let o = this.offset.get(id);
    if (!o) {
      const p = cursorPoint(hand, true);
      o = { x: p.x - tip.x, y: p.y - tip.y };
      this.offset.set(id, o);
    }
    return { x: tip.x + o.x, y: tip.y + o.y };
  }

  keep(ids: ReadonlySet<number>): void {
    for (const id of [...this.offset.keys()]) if (!ids.has(id)) this.offset.delete(id);
  }
}

export interface PinchState {
  /** the pinch, after hysteresis and the wait in each direction */
  closed: boolean;
  /** thumb tip to index tip in hand scales: 3D when the tracker gives it, else from the picture */
  gap: number;
  /** read in 3D */
  in3d: boolean;
  /** a fist (index curled in): never a pinch, however close the thumb is */
  fist: boolean;
}

/**
 * Per hand: whether thumb and index are pressed together. Read in 3D when the hand has world
 * landmarks (turning the hand changes nothing), else from the picture; with hysteresis (closes
 * below 0.33, opens above 0.5); a fist never pinches; and a change must hold for `closeMs` /
 * `openMs` before it counts, so a one-frame glimpse never presses anything and a one-frame dropout
 * never lifts the pen.
 */
export class PinchReader {
  private state = new Map<number, { closed: boolean; want: boolean; since: number }>();

  update(hands: readonly { id: number; lm: Landmarks; world?: World | null }[], now: number): Map<number, PinchState> {
    const out = new Map<number, PinchState>();
    const next = new Map<number, { closed: boolean; want: boolean; since: number }>();
    for (const h of hands) {
      const in3d = !!h.world && h.world.length >= 21;
      const gap = in3d ? pinchGap3(h.world!) : pinchGap(h.lm);
      const fist = in3d ? indexReach3(h.world!) < PINCH.minReach : false;
      const s = this.state.get(h.id) ?? { closed: false, want: false, since: now };
      // what the fingers say now, with hysteresis about the pinch as it stands
      const want = s.closed ? gap <= PINCH.open && !fist : gap < PINCH.close && !fist;
      if (want !== s.want) {
        s.want = want;
        s.since = now;
      }
      if (want !== s.closed && now - s.since >= (want ? PINCH.closeMs : PINCH.openMs)) s.closed = want;
      next.set(h.id, s);
      out.set(h.id, { closed: s.closed, gap, in3d, fist });
    }
    this.state = next;
    return out;
  }

  reset(): void {
    this.state.clear();
  }
}

export const DWELL = {
  /** Hold the fingertip on a button this long to press it (ms). */
  holdMs: 900,
  /** A button within this many pixels of the fingertip counts as under it, when nothing is. */
  slackPx: 8,
  /** After a press, this hand presses nothing for this long (ms)... */
  cooldownMs: 600,
} as const;

/**
 * Pressing by holding still. Each hand presses at most one target: the one its fingertip is on.
 * The ring fills over `holdMs`; after a press the hand must leave that target (and wait out the
 * cooldown) before it can press again, so a toggle never flips back and forth under a resting hand.
 */
export class Dwell<T> {
  private state = new Map<number, { target: T | null; since: number; spent: T | null; coolUntil: number }>();

  /** Advance one hand. Returns how far the press is (0..1) and whether it fired now. */
  update(hand: number, target: T | null, now: number, same: (a: T, b: T) => boolean = (a, b) => a === b): { progress: number; fired: boolean } {
    let s = this.state.get(hand);
    if (!s) {
      s = { target: null, since: now, spent: null, coolUntil: 0 };
      this.state.set(hand, s);
    }
    const eq = (a: T | null, b: T | null) => (a === null || b === null ? a === b : same(a, b));
    if (!eq(target, s.target)) {
      s.target = target;
      s.since = now;
      if (!eq(target, s.spent)) s.spent = null;
    }
    if (target === null || now < s.coolUntil || eq(target, s.spent)) return { progress: 0, fired: false };
    const k = (now - Math.max(s.since, s.coolUntil)) / DWELL.holdMs;
    if (k >= 1) {
      s.spent = target;
      s.coolUntil = now + DWELL.cooldownMs;
      return { progress: 1, fired: true };
    }
    return { progress: clamp(k, 0, 1), fired: false };
  }

  /** Start this hand's press over (it pinched, or left). */
  reset(hand: number): void {
    this.state.delete(hand);
  }

  /** Forget hands that are gone. */
  keep(ids: ReadonlySet<number>): void {
    for (const id of [...this.state.keys()]) if (!ids.has(id)) this.state.delete(id);
  }
}

/**
 * A pinch presses once it has settled: held at least `ms` and still (moving less than `still` hand
 * scales a frame), or at most `maxMs` whatever it does, or at once when it moves `move` hand scales
 * on purpose.
 */
export const SETTLE = {
  ms: 100,
  maxMs: 250,
  still: 0.04,
  move: 0.3,
} as const;

export const HOLD = {
  /** A pinch held this still (hand scales from where it closed)... */
  still: 0.2,
  /** ...for this long is a "hold" (ms): it finishes a polygon. */
  ms: 900,
} as const;

/** A pinch held still: fires once per pinch. */
export class PinchHold {
  private from: Pt | null = null;
  private since = 0;
  private fired = false;

  update(closed: boolean, at: Pt, scale: number, now: number): boolean {
    if (!closed) {
      this.from = null;
      this.fired = false;
      return false;
    }
    if (!this.from || dist(at, this.from) > HOLD.still * scale) {
      // moving: the hold starts again from here (a pinch that drew a line can still end in a hold)
      this.from = at;
      this.since = now;
      return false;
    }
    if (!this.fired && now - this.since >= HOLD.ms) {
      this.fired = true;
      return true;
    }
    return false;
  }
}
