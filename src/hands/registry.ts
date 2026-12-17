/**
 * Keeping hands from frame to frame, and placing them on the screen. Pure: no camera, no DOM.
 * Adapted from the author's own ECLIPSE (src/input/camera.ts, MIT).
 */
import { handScale, lm, palmCenter, TIP, type Landmarks, type Pt, type World } from "./geometry.ts";
import { CAM_W, GLIDE, HandFilter, glide } from "./tracking.ts";

export interface TrackedHand {
  id: number;
  /** Smoothed landmarks, camera units. */
  lm: Landmarks;
  /** The same hand in 3D (metres), when the tracker gives it: what pinches and finger counts are read from. */
  world: World | null;
  lastSeen: number;
  coasting: boolean;
  /** Filtered palm velocity, camera units per second: to predict where it is going, and to tell crossing hands apart. */
  vx: number;
  vy: number;
  /** Camera frames it has been found in, up to CONFIRM_FRAMES. Only a confirmed hand is shown. */
  seen: number;
}

/** A new hand is shown only once it has been found this many camera frames in a row (a glimpse never shows). */
export const CONFIRM_FRAMES = 3;
/** Keep a hand alive this long after the tracker loses it, so one dropped frame never lifts the pen (ms). */
export const COAST_MS = 380;
/** A detection this far (camera units) from where a known hand should be by now is a different hand. */
export const MATCH = 520;
/** Movement about the centre is magnified this much, so the screen's edges are reachable without leaving the picture. */
export const REACH_GAIN = 1.18;
/** A hand whose palm is this far below the screen (share of its height) is resting out of the picture. */
export const OFF_BOTTOM = 0.06;

/** A normalised MediaPipe landmark to camera units, mirrored once (the picture is a mirror, like a selfie). */
export function fromCamera(nx: number, ny: number, camH: number): Pt {
  return { x: (1 - nx) * CAM_W, y: ny * camH };
}

/** Camera units → screen pixels: cover-fit the picture into the screen, then magnify about the centre. */
export function camToScreen(p: Pt, camH: number, sw: number, sh: number, reach = REACH_GAIN): Pt {
  const s = Math.max(sw / CAM_W, sh / camH);
  const x = p.x * s - (CAM_W * s - sw) / 2;
  const y = p.y * s - (camH * s - sh) / 2;
  return { x: (x - sw / 2) * reach + sw / 2, y: (y - sh / 2) * reach + sh / 2 };
}

/** The inverse of camToScreen (used by the simulated hands). */
export function screenToCam(p: Pt, camH: number, sw: number, sh: number, reach = REACH_GAIN): Pt {
  const s = Math.max(sw / CAM_W, sh / camH);
  const x = (p.x - sw / 2) / reach + sw / 2;
  const y = (p.y - sh / 2) / reach + sh / 2;
  return { x: (x + (CAM_W * s - sw) / 2) / s, y: (y + (camH * s - sh) / 2) / s };
}

/**
 * Whether a hand (screen pixels) is in use: its palm is on the screen, or only just below it, or it
 * points up at the bottom row of buttons from just below the screen. A hand resting low, fingers
 * peeking up at the bottom edge of the picture, is not.
 */
export function inPlay(hand: Landmarks, sh: number): boolean {
  const c = palmCenter(hand);
  if (c.y <= sh * (1 + OFF_BOTTOM)) return true;
  const s = handScale(hand),
    tip = lm(hand, TIP);
  return c.y <= sh + REACH_BELOW * s && tip.y <= sh - INSIDE * s && tip.y < c.y - POINTING * s;
}
/** Reaching for the bottom row: the palm may be this many hand scales below the screen... */
export const REACH_BELOW = 1.4;
/** ...when the index fingertip is at least this many hand scales above the palm (the hand points up). */
export const POINTING = 0.7;
/** ...and the fingertip is this many hand scales inside the screen, not just peeking over its edge. */
export const INSIDE = 0.25;

/**
 * Keeps up to two hands: matches each detection to where a known hand should be by now (so ids do
 * not swap when hands cross), smooths each with a One Euro filter, and lets a hand that drops out
 * for a moment glide on.
 */
export class HandRegistry {
  hands: TrackedHand[] = [];
  private filters = new Map<number, HandFilter>();
  private nextId = 1;

  /** Where a known hand's palm should be at `now`, had it kept going. */
  private expected(h: TrackedHand, now: number): Pt {
    const c = palmCenter(h.lm);
    const t = Math.min(now - h.lastSeen, GLIDE.coastMs) / 1000;
    return { x: c.x + h.vx * t, y: c.y + h.vy * t };
  }

  /** One camera frame's detections (camera units), with each one's 3D landmarks when the tracker has them. */
  update(detections: Landmarks[], now: number, worlds?: readonly (World | null | undefined)[]): TrackedHand[] {
    const free = new Set(this.hands.map((_, i) => i));
    const pairs: { d: number; det: number; hand: number }[] = [];
    detections.forEach((lm, det) => {
      const c = palmCenter(lm);
      this.hands.forEach((h, hand) => {
        const e = this.expected(h, now);
        pairs.push({ d: Math.hypot(c.x - e.x, c.y - e.y), det, hand });
      });
    });
    pairs.sort((a, b) => a.d - b.d);
    const usedDet = new Set<number>();
    for (const p of pairs) {
      if (usedDet.has(p.det) || !free.has(p.hand) || p.d > MATCH) continue;
      usedDet.add(p.det);
      free.delete(p.hand);
      const h = this.hands[p.hand]!;
      const f = this.filters.get(h.id)!;
      h.lm = f.filter(detections[p.det]!, now, worlds?.[p.det]);
      h.world = f.world;
      h.vx = f.velocity.x;
      h.vy = f.velocity.y;
      h.lastSeen = now;
      h.coasting = false;
      h.seen = Math.min(CONFIRM_FRAMES, h.seen + 1);
    }
    detections.forEach((lm, det) => {
      if (usedDet.has(det)) return;
      const f = new HandFilter();
      const h: TrackedHand = { id: this.nextId++, lm: f.filter(lm, now, worlds?.[det]), world: null, lastSeen: now, coasting: false, vx: 0, vy: 0, seen: 1 };
      h.world = f.world;
      this.filters.set(h.id, f);
      this.hands.push(h);
    });
    this.hands = this.hands.filter((h) => {
      if (h.lastSeen === now) return true;
      // a hand not yet confirmed that is missed even once was a glimpse
      if (h.seen < CONFIRM_FRAMES) return false;
      h.coasting = true;
      return now - h.lastSeen < COAST_MS;
    });
    if (this.hands.length > 2) this.hands = this.hands.sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 2);
    for (const id of [...this.filters.keys()]) if (!this.hands.some((h) => h.id === id)) this.filters.delete(id);
    return this.hands;
  }

  /** The confirmed hands as they should be shown at `now`: moved on by their velocity since their last detection. */
  view(now: number): TrackedHand[] {
    // age hands out even if the camera stalls
    this.hands = this.hands.filter((h) => now - h.lastSeen < COAST_MS);
    return this.hands
      .filter((h) => h.seen >= CONFIRM_FRAMES)
      .map((h) => ({ ...h, lm: glide(h.lm, { x: h.vx, y: h.vy }, now - h.lastSeen, h.coasting) }));
  }

  clear(): void {
    this.hands = [];
    this.filters.clear();
  }
}
