/**
 * Turns hands into actions, one frame at a time. Pure: it is handed the hands (screen pixels) and
 * a `probe` that says what is under a point, and returns what to do; dom.ts carries the actions
 * out. Unit-tested with fake targets (tests/hands-router.test.ts).
 *
 * A pinch is the mouse button: it presses what is under it, drags it, and releases it. Only one
 * hand presses at a time. Holding the fingertip still on a button presses it (dwell). Two hands
 * pinching over the 3D view zoom it.
 */
import { dist, type Pt } from "./geometry.ts";
import { Dwell, PinchHold, SETTLE } from "./gestures.ts";

export type TargetKind =
  /** a registered drawing surface: gets down / move / up calls directly (the draw pad) */
  | "surface"
  /** the 3D view: pointer events (orbit, select, Move) */
  | "scene"
  /** a range input: pinch and slide */
  | "slider"
  /** an element with its own pointer handling (a dial): pointer events */
  | "pointer"
  /** a button, chip, menu item, checkbox: pressed by a quick pinch or by holding still */
  | "press"
  /** a text field: focused, to type in */
  | "field"
  /** an empty spot in a panel that scrolls: pinch-drag scrolls it */
  | "scroll"
  | "none";

export interface Target<E = unknown> {
  kind: TargetKind;
  el: E | null;
  /** the 3D view: the part under the point, if any ("objKey:partId") */
  part?: string | null;
}

export const NONE: Target<never> = { kind: "none", el: null };

/** One hand this frame, in screen pixels. */
export interface HandIn {
  id: number;
  /** the index fingertip: what holds still to press a button */
  tip: Pt;
  /** the fingertip sliding to the pinch point as the thumb comes in: where the pen goes */
  cursor: Pt;
  closed: boolean;
  /** hand scale in pixels (wrist to middle knuckle) */
  scale: number;
  /**
   * The hand is showing a finger sign that means something here: holding still over the 3D view
   * is then the sign being held, not a press on the part under the fingertip (buttons still press).
   */
  signing?: boolean;
}

export type Probe<E> = (p: Pt, forPress: boolean) => Target<E>;

export type Action<E = unknown> =
  | { type: "hover"; hand: number; target: Target<E>; p: Pt }
  | { type: "down"; hand: number; target: Target<E>; p: Pt }
  | { type: "move"; hand: number; target: Target<E>; p: Pt }
  /** `tap`: released over what it pressed (a click) */
  | { type: "up"; hand: number; target: Target<E>; p: Pt; tap: boolean }
  /** a pinch held still (finishes a polygon) */
  | { type: "hold"; hand: number; target: Target<E>; p: Pt }
  /** holding the fingertip still fired: press this target once */
  | { type: "press"; hand: number; target: Target<E>; p: Pt }
  /**
   * Two hands pinching over the 3D view: `zoom` (distance ratio, 1 = none), `twist` (radians the
   * line between the hands turned, clockwise positive) and `dx`/`dy` (pixels both hands moved together).
   */
  | { type: "nav"; zoom: number; twist: number; dx: number; dy: number; center: Pt };

/**
 * Two-hand view control. Each part starts only once it is clearly meant, so zooming does not wobble
 * the view and turning does not zoom: the distance must change by `zoom` (a ratio, as a logarithm),
 * the line between the hands turn by `twist` (radians), or both hands move together by `move` hand lengths.
 */
export const NAV = {
  zoom: 0.06,
  twist: (10 * Math.PI) / 180,
  move: 0.35,
} as const;

const wrapAngle = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

export interface CursorOut<E = unknown> {
  id: number;
  p: Pt;
  tip: Pt;
  closed: boolean;
  /** this hand is pressing something (drawing, dragging) */
  pressing: boolean;
  /** this hand is one of two zooming */
  zooming: boolean;
  /** 0..1 while holding still on a target */
  dwell: number;
  dwellTarget: Target<E> | null;
}

export const sameTarget = <E>(a: Target<E>, b: Target<E>): boolean => a.kind === b.kind && a.el === b.el && (a.part ?? null) === (b.part ?? null);

/** What can be pressed by holding the fingertip still on it. */
const dwellable = <E>(t: Target<E>): boolean => t.kind === "press" || t.kind === "field" || (t.kind === "scene" && !!t.part);

/** The line between two hands' cursors: its length, its angle and its middle. */
function pairOf(a: HandIn, b: HandIn): { d: number; ang: number; mid: Pt } {
  return { d: dist(a.cursor, b.cursor), ang: Math.atan2(b.cursor.y - a.cursor.y, b.cursor.x - a.cursor.x), mid: { x: (a.cursor.x + b.cursor.x) / 2, y: (a.cursor.y + b.cursor.y) / 2 } };
}

export class HandRouter<E = unknown> {
  /**
   * The pinch that presses. It starts (`down`) once it has settled: the fingers keep squeezing for a
   * moment after they touch, and the point between them slides, which would hook a stroke's start
   * or nudge a slider. A quick tap still presses, at once, when it opens. `down` is where it pressed,
   * `travel` how far it has gone from there since.
   */
  private press: { hand: number; target: Target<E>; last: Pt; started: boolean; since: number; from: Pt; down: Pt; travel: number } | null = null;
  /** two hands pinching over the 3D view: where they started, where they were last frame, and which parts are live */
  private zoom: {
    a: number;
    b: number;
    start: { d: number; ang: number; mid: Pt };
    last: { d: number; ang: number; mid: Pt };
    live: { zoom: boolean; twist: boolean; move: boolean };
  } | null = null;
  /** hands that must open before they can press again */
  private blocked = new Set<number>();
  private was = new Map<number, boolean>();
  private dwell = new Dwell<Target<E>>();
  private holds = new Map<number, PinchHold>();

  /** Whether some hand is pressing something right now. */
  get busy(): boolean {
    return !!this.press || !!this.zoom;
  }

  step(hands: readonly HandIn[], probe: Probe<E>, now: number): { actions: Action<E>[]; cursors: CursorOut<E>[] } {
    const actions: Action<E>[] = [];
    const ids = new Set(hands.map((h) => h.id));
    const byId = new Map(hands.map((h) => [h.id, h]));

    // a hand that is gone lets go of what it held
    if (this.press && !ids.has(this.press.hand)) {
      if (this.press.started) actions.push({ type: "up", hand: this.press.hand, target: this.press.target, p: this.press.last, tap: false });
      this.press = null;
    }
    if (this.zoom) {
      const a = byId.get(this.zoom.a),
        b = byId.get(this.zoom.b);
      if (!a || !b || !a.closed || !b.closed) {
        // the hand still pinching waits until it opens: no sudden orbit after a zoom
        for (const h of [a, b]) if (h?.closed) this.blocked.add(h.id);
        this.zoom = null;
      } else {
        const z = this.zoom;
        const now2 = pairOf(a, b);
        const scale = (a.scale + b.scale) / 2;
        if (!z.live.zoom && Math.abs(Math.log(now2.d / Math.max(1, z.start.d))) > NAV.zoom) z.live.zoom = true;
        if (!z.live.twist && Math.abs(wrapAngle(now2.ang - z.start.ang)) > NAV.twist) z.live.twist = true;
        if (!z.live.move && dist(now2.mid, z.start.mid) > NAV.move * scale) z.live.move = true;
        const zoom = z.live.zoom && now2.d > 1 && z.last.d > 1 ? now2.d / z.last.d : 1;
        const twist = z.live.twist ? wrapAngle(now2.ang - z.last.ang) : 0;
        const dx = z.live.move ? now2.mid.x - z.last.mid.x : 0,
          dy = z.live.move ? now2.mid.y - z.last.mid.y : 0;
        if (Math.abs(zoom - 1) > 1e-4 || Math.abs(twist) > 1e-4 || Math.abs(dx) > 0.05 || Math.abs(dy) > 0.05) actions.push({ type: "nav", zoom, twist, dx, dy, center: now2.mid });
        z.last = now2;
      }
    }

    // two hands pinching over the 3D view: zoom
    const closing = hands.filter((h) => h.closed && !this.blocked.has(h.id));
    if (!this.zoom && closing.length === 2) {
      const [a, b] = closing as [HandIn, HandIn];
      const onScene = (h: HandIn) => (this.press?.hand === h.id ? this.press.target.kind === "scene" : !this.was.get(h.id) && probe(h.cursor, true).kind === "scene");
      if (onScene(a) && onScene(b)) {
        if (this.press?.started) actions.push({ type: "up", hand: this.press.hand, target: this.press.target, p: this.press.last, tap: false });
        this.press = null;
        const p = pairOf(a, b);
        this.zoom = { a: a.id, b: b.id, start: p, last: p, live: { zoom: false, twist: false, move: false } };
      }
    }

    const cursors: CursorOut<E>[] = [];
    let hovered = false;
    for (const h of hands) {
      const was = this.was.get(h.id) ?? false;
      this.was.set(h.id, h.closed);
      if (!h.closed) this.blocked.delete(h.id);
      let hold = this.holds.get(h.id);
      if (!hold) this.holds.set(h.id, (hold = new PinchHold()));
      const zooming = !!this.zoom && (this.zoom.a === h.id || this.zoom.b === h.id);
      const out: CursorOut<E> = { id: h.id, p: h.cursor, tip: h.tip, closed: h.closed, pressing: false, zooming, dwell: 0, dwellTarget: null };
      cursors.push(out);
      if (zooming) {
        this.dwell.reset(h.id);
        continue;
      }

      if (h.closed) {
        this.dwell.reset(h.id);
        if (!was && !this.press && !this.blocked.has(h.id)) {
          const t = probe(h.cursor, true);
          if (t.kind !== "none") this.press = { hand: h.id, target: t, last: h.cursor, started: false, since: now, from: h.cursor, down: h.cursor, travel: 0 };
        } else if (!was && this.press && this.press.hand !== h.id) {
          // another hand is already pressing: this pinch does nothing until it opens again
          this.blocked.add(h.id);
        }
        const pr = this.press;
        if (pr?.hand === h.id && !pr.started) {
          out.pressing = true;
          if (dist(h.cursor, pr.from) > SETTLE.move * h.scale) {
            // a deliberate move straight away: press where the pinch was, then follow
            pr.started = true;
            pr.down = pr.last;
            actions.push({ type: "down", hand: h.id, target: pr.target, p: pr.last });
          } else if ((now - pr.since >= SETTLE.ms && dist(h.cursor, pr.last) < SETTLE.still * h.scale) || now - pr.since >= SETTLE.maxMs) {
            pr.started = true;
            pr.last = h.cursor;
            pr.down = h.cursor;
            actions.push({ type: "down", hand: h.id, target: pr.target, p: h.cursor });
            continue;
          } else {
            pr.last = h.cursor;
            continue;
          }
        }
        if (this.press?.hand === h.id) {
          out.pressing = true;
          if (h.cursor.x !== this.press.last.x || h.cursor.y !== this.press.last.y) {
            this.press.last = h.cursor;
            this.press.travel = Math.max(this.press.travel, dist(h.cursor, this.press.down));
            actions.push({ type: "move", hand: h.id, target: this.press.target, p: h.cursor });
          }
          if (hold.update(true, h.cursor, h.scale, now)) actions.push({ type: "hold", hand: h.id, target: this.press.target, p: h.cursor });
        }
        continue;
      }

      hold.update(false, h.cursor, h.scale, now);
      if (this.press?.hand === h.id) {
        const pr = this.press;
        const t = pr.target;
        // a quick tap that never settled: it presses now, where the pinch was
        if (!pr.started) actions.push({ type: "down", hand: h.id, target: t, p: pr.last });
        // it lets go where the pinch last was: opening the fingers slides the cursor back to the fingertip,
        // which would hook a stroke's end, miss a small button, or make a tap on the 3D view a drag
        // (a pointer click that moves more than 2 px is not a click there, so a tap lets go where it pressed)
        const still = !pr.started || pr.travel <= SETTLE.move * h.scale;
        let tap = false;
        if (t.kind === "scene") tap = still;
        else if (t.kind === "press" || t.kind === "field") tap = sameTarget(probe(pr.last, true), t);
        const p = t.kind === "scene" && still ? (pr.started ? pr.down : pr.last) : pr.last;
        actions.push({ type: "up", hand: h.id, target: t, p, tap });
        this.press = null;
        this.dwell.reset(h.id);
        continue;
      }

      // an open hand: the first one over the drawing pad or the 3D view moves the pointer there
      if (!this.press && !hovered) {
        const t = probe(h.cursor, false);
        if (t.kind === "surface" || t.kind === "scene") {
          hovered = true;
          actions.push({ type: "hover", hand: h.id, target: t, p: h.cursor });
        }
      }
      // holding the fingertip still on a button presses it
      const under = probe(h.tip, false);
      const target = dwellable(under) && !(h.signing && under.kind === "scene") ? under : null;
      const r = this.dwell.update(h.id, target, now, sameTarget);
      out.dwell = r.progress;
      out.dwellTarget = target;
      if (r.fired && target) actions.push({ type: "press", hand: h.id, target, p: h.tip });
    }

    for (const id of [...this.was.keys()]) if (!ids.has(id)) this.was.delete(id);
    for (const id of [...this.holds.keys()]) if (!ids.has(id)) this.holds.delete(id);
    for (const id of [...this.blocked]) if (!ids.has(id)) this.blocked.delete(id);
    this.dwell.keep(ids);
    return { actions, cursors };
  }

  /** Let go of everything (hands mode turned off). */
  release(): Action<E>[] {
    const out: Action<E>[] = [];
    if (this.press?.started) out.push({ type: "up", hand: this.press.hand, target: this.press.target, p: this.press.last, tap: false });
    this.press = null;
    this.zoom = null;
    this.blocked.clear();
    this.was.clear();
    this.holds.clear();
    return out;
  }
}
