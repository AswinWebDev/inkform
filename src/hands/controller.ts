/**
 * "Use hands": the optional mode in which webcam hands draw, pick and press instead of the mouse.
 * Off by default; mouse, pen and touch keep working the whole time. This module owns the mode's
 * state and its frame loop: hands (camera or ?sim) → screen → gestures → router → page.
 */
import { create } from "zustand";
import { setGizmo, useStore } from "../state/store.ts";
import { CameraHands, type CameraState, type HandSource } from "./camera.ts";
import { activeSigns, DomHands, patchPointerCapture, probe, setSceneHover, type SignHandler } from "./dom.ts";
import { handScale, lm, palmCenter, TIP, type Landmarks, type Pt, type World } from "./geometry.ts";
import { PinchCursor, PinchReader, type PinchState } from "./gestures.ts";
import { camToScreen, inPlay } from "./registry.ts";
import { HandRouter, type CursorOut, type HandIn } from "./router.ts";
import { countOf, fingerMask, SIGN, SignReader, thumbIn, type SignIn } from "./signs.ts";
import { SimHands } from "./sim.ts";

export type HandsStatus = CameraState;

interface HandsState {
  status: HandsStatus;
  message: string;
  /** simulated hands (?sim): the camera is never started */
  sim: boolean;
  /** how tracking is doing, for the status line */
  info: string;
}

export const isSim = () => typeof location !== "undefined" && new URLSearchParams(location.search).has("sim");

export const useHands = create<HandsState>(() => ({ status: "off", message: "", sim: isSim(), info: "" }));

/** One drawn frame: hands in screen pixels and what each cursor is doing. */
export interface HandsFrame {
  hands: { id: number; lm: Landmarks }[];
  cursors: CursorOut<Element>[];
  flash: { el: Element; at: number } | null;
  /** finger signs being held: what they would pick and how far along (0..1), by the hand */
  signs: { id: number; count: number; label: string; k: number; at: Pt }[];
  /** a sign that just picked something, for a moment */
  picked: { id: number; label: string; at: Pt; t: number } | null;
  /** what each hand reads as (shown with ?handsdebug): pinch, fingers up, thumb, and what its sign is doing */
  readings: { id: number; at: Pt; pinch: PinchState; count: number; thumb: number; sign: string }[];
}

/** ?handsdebug: each hand's pinch reading and finger count are drawn beside it, for tuning on real hands. */
export const isDebug = () => typeof location !== "undefined" && new URLSearchParams(location.search).has("handsdebug");

type FrameListener = (f: HandsFrame | null) => void;
const listeners = new Set<FrameListener>();
export function onHandsFrame(f: FrameListener): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

let source: HandSource | null = null;
let router = new HandRouter<Element>();
let pinches = new PinchReader();
let pens = new PinchCursor();
let signs = new SignReader();
const dom = new DomHands();
/** the hand that last pressed something: while both hands are in view, the other one signs faster */
let drawingHand: number | null = null;
/** when each hand's pinch was last closed (signs wait until the hand has unfolded) */
const lastClosed = new Map<number, number>();
/** until when each hand counts as showing a sign that means something (a misread frame keeps it) */
const signingUntil = new Map<number, number>();
let picked: HandsFrame["picked"] = null;
let raf = 0;
let ticker: ReturnType<typeof setInterval> | null = null;
/** a start that is superseded (turned off while the camera was opening) must not turn hands back on */
let generation = 0;

function frame(): void {
  if (!ticker) raf = requestAnimationFrame(frame);
  if (!source) return;
  const now = performance.now();
  const sw = innerWidth,
    sh = innerHeight;
  const tracked = source.view(now);
  const screen = tracked
    .map((h) => ({
      id: h.id,
      lm: h.lm.map((p) => camToScreen(p, source!.camH, sw, sh)),
      world: h.world,
      // palm speed in hand lengths a second (signs need a still hand)
      speed: Math.hypot(h.vx, h.vy) / handScale(h.lm),
    }))
    // a hand resting at the bottom edge of the picture is not in use
    .filter((h) => inPlay(h.lm, sh));
  const ids = new Set(screen.map((h) => h.id));
  const pinch = pinches.update(screen, now);
  pens.keep(ids);
  // the draw pad's signs while it is open, else the 3D view's
  const handler = activeSigns() ?? sceneSigns;
  const reads = new Map<number, Reading>(
    screen.map((h) => {
      const mask = fingerMask(h.lm, h.world);
      const thumb = thumbIn(h.lm, h.world);
      return [h.id, { mask, count: countOf(mask), thumb, tucked: thumb >= SIGN.thumbAcross }];
    }),
  );
  const hands: HandIn[] = screen.map((h) => {
    const p = pinch.get(h.id)!;
    const r = reads.get(h.id)!;
    if (p.closed) {
      lastClosed.set(h.id, now);
      signs.pinched(h.id, r.mask, now);
    }
    // showing a sign that means something here: held still over the 3D view, it is the sign being
    // held, not a press on the part under the fingertip (through a misread frame or two as well)
    if (!p.closed && r.tucked && handler.label(r.count) !== null && handler.current() !== r.count) signingUntil.set(h.id, now + SIGN.graceMs);
    const signing = !p.closed && now <= (signingUntil.get(h.id) ?? -Infinity);
    return { id: h.id, tip: lm(h.lm, TIP), cursor: pens.update(h.id, h.lm, p.closed, p.gap), closed: p.closed, scale: handScale(h.lm), signing };
  });
  for (const id of [...lastClosed.keys()]) if (!ids.has(id)) lastClosed.delete(id);
  for (const id of [...signingUntil.keys()]) if (!ids.has(id)) signingUntil.delete(id);
  const { actions, cursors } = router.step(hands, probe, now);
  // the hand that presses is the drawing hand; the pose it pressed with is no sign (until it moves away)
  for (const a of actions)
    if (a.type === "down" || a.type === "press") {
      drawingHand = a.hand;
      const h = screen.find((x) => x.id === a.hand);
      signs.spend(a.hand, reads.get(a.hand)?.count ?? -1, h ? palmCenter(h.lm) : undefined, now);
    }
  dom.run(actions);
  const why = new Map<number, string>();
  const signed = readSigns(screen, pinch, reads, cursors, now, handler, why);
  const f: HandsFrame = {
    hands: screen,
    cursors,
    flash: dom.flash,
    signs: signed,
    picked: picked && now - picked.t < 900 ? picked : null,
    readings: screen.map((h) => {
      const r = reads.get(h.id)!;
      return { id: h.id, at: palmCenter(h.lm), pinch: pinch.get(h.id)!, count: r.count, thumb: r.thumb, sign: why.get(h.id) ?? "" };
    }),
  };
  for (const l of listeners) l(f);
  lastFrame = f;
}

/** What a hand's fingers read as this frame. */
interface Reading {
  mask: number;
  count: number;
  /** how far the thumb is folded in (thumbIn); a sign needs at least SIGN.thumbAcross */
  thumb: number;
  tucked: boolean;
}

/**
 * Finger signs: which hands may sign now, how far each is, and the pick when one completes. A hand
 * signs when its thumb is folded in, clear of the index tip, and the hand is still (a misread frame
 * or two is forgiven), and not while it pinches or just after, presses, zooms or aims at a button.
 * While both hands are in view and one has been drawing, the other one signs faster. `why` gets each
 * hand's sign state in words, for ?handsdebug.
 */
function readSigns(screen: { id: number; lm: Landmarks; world: World | null; speed: number }[], pinch: Map<number, PinchState>, reads: Map<number, Reading>, cursors: CursorOut<Element>[], now: number, handler: SignHandler, why: Map<number, string>): HandsFrame["signs"] {
  const two = screen.length === 2 && drawingHand !== null && screen.some((h) => h.id === drawingHand);
  const debug = isDebug();
  const ins: SignIn[] = screen.map((h) => {
    const p = pinch.get(h.id)!;
    const r = reads.get(h.id)!;
    const c = cursors.find((x) => x.id === h.id);
    const other = two && h.id !== drawingHand;
    const justPinched = now - (lastClosed.get(h.id) ?? -Infinity) < SIGN.afterPinchMs;
    const blocked = !c || p.closed || c.pressing || c.zooming || c.dwell > 0 || justPinched;
    const apart = p.gap >= SIGN.openGap || p.fist;
    const still = h.speed <= SIGN.stillPerSec;
    // counting on your fingers folds the thumb in; a hand aiming to pinch holds it out
    const ready = r.tucked && apart && still;
    if (debug)
      why.set(
        h.id,
        p.closed ? "pinching" : justPinched ? "just pinched" : c?.pressing ? "pressing" : c?.zooming ? "zooming" : c && c.dwell > 0 ? "on a button" : !r.tucked ? "thumb out" : !apart ? "thumb at the index tip" : !still ? "moving" : "",
      );
    // over the drawing, pointing is aiming: a sign there must be held longer
    const overDrawing = !!c && probe(c.p, false).kind === "surface";
    return { id: h.id, count: r.count, mask: r.mask, blocked, ready, holdMs: other ? SIGN.otherHandMs : SIGN.holdMs * (overDrawing ? SIGN.overDrawing : 1), at: palmCenter(h.lm), scale: handScale(h.lm) };
  });
  const { shown, fired } = signs.update(ins, now, (n) => handler.label(n) !== null && handler.current() !== n);
  if (debug)
    for (const h of screen) {
      if (why.get(h.id)) continue;
      const r = reads.get(h.id)!;
      const label = handler.label(r.count);
      const s = shown.find((x) => x.id === h.id);
      why.set(h.id, s ? `${label} ${Math.round(s.k * 100)}%` : label === null ? "means nothing here" : handler.current() === r.count ? `already ${label}` : signs.isSpent(h.id) ? "spent: change count or move away" : "settling");
    }
  const out: HandsFrame["signs"] = [];
  for (const s of shown) {
    const h = screen.find((x) => x.id === s.id)!;
    const label = handler.label(s.count);
    if (label) out.push({ id: s.id, count: s.count, label, k: s.k, at: palmCenter(h.lm) });
  }
  if (fired) {
    const label = handler.label(fired.count);
    const h = screen.find((x) => x.id === fired.id)!;
    handler.apply(fired.count);
    const btn = handler.button?.(fired.count);
    if (btn) dom.flash = { el: btn, at: now };
    if (label) picked = { id: fired.id, label, at: palmCenter(h.lm), t: now };
  }
  return out;
}

/**
 * Finger signs in the 3D view, for the selected part: two fingers Move, three Turn, a fist puts the
 * handle away. One finger means nothing here: pointing is how a part is chosen.
 */
const SCENE_SIGNS: Record<number, { label: string; gizmo: "translate" | "rotate" | null; button: string | null }> = {
  0: { label: "Handle off", gizmo: null, button: null },
  2: { label: "Move", gizmo: "translate", button: "Move" },
  3: { label: "Turn", gizmo: "rotate", button: "Turn" },
};

const sceneSigns: SignHandler = {
  label(count) {
    const s = useStore.getState();
    if (s.readOnly || s.drawOpen || s.selection?.partIds.length !== 1) return null;
    return SCENE_SIGNS[count]?.label ?? null;
  },
  current() {
    const g = useStore.getState().gizmo;
    return g === "translate" ? 2 : g === "rotate" ? 3 : g === null ? 0 : null;
  },
  apply(count) {
    const s = useStore.getState();
    const sign = SCENE_SIGNS[count];
    const sel = s.selection;
    if (!sign || !sel || sel.partIds.length !== 1) return;
    void setGizmo(sel.key, sel.partIds[0]!, sign.gizmo);
  },
  button(count) {
    const name = SCENE_SIGNS[count]?.button;
    return name ? ([...document.querySelectorAll(".inspector button")].find((b) => b.textContent?.trim() === name) ?? null) : null;
  },
};

let sim: SimHands | null = null;
let lastFrame: HandsFrame | null = null;

function begin(src: HandSource): void {
  source = src;
  router = new HandRouter<Element>();
  pinches = new PinchReader();
  pens = new PinchCursor();
  signs = new SignReader();
  drawingHand = null;
  lastClosed.clear();
  signingUntil.clear();
  picked = null;
  patchPointerCapture();
  setSceneHover(() => {
    const h = useStore.getState().hover;
    return h ? `${h.key}:${h.partId}` : null;
  });
  halt();
  // the camera's hands are read once per displayed frame; simulated hands (automated runs) on a
  // steady timer, so a throttled or background page still runs them at full rate
  if (src instanceof SimHands) ticker = setInterval(frame, 16);
  else raf = requestAnimationFrame(frame);
}

function halt(): void {
  cancelAnimationFrame(raf);
  if (ticker) clearInterval(ticker);
  ticker = null;
}

/** Turns hands mode on: asks for the camera (only now, never before), or starts simulated hands with ?sim. */
export async function startHands(): Promise<void> {
  const st = useHands.getState();
  if (st.status === "on" || st.status === "starting") return;
  const gen = ++generation;
  if (st.sim) {
    sim = new SimHands();
    sim.start();
    exposeSim(sim);
    begin(sim);
    useHands.setState({ status: "on", message: "", info: sim.info() });
    return;
  }
  useHands.setState({ status: "starting", message: "Starting the camera…", info: "" });
  const cam = new CameraHands((message) => stopHands(message, "error"));
  const res = await cam.start();
  if (gen !== generation) {
    cam.stop();
    return;
  }
  if (res.state !== "on") {
    cam.stop();
    useHands.setState({ status: res.state, message: res.message });
    return;
  }
  begin(cam);
  useHands.setState({ status: "on", message: "" });
  infoTimer = setInterval(() => useHands.setState({ info: cam.info() }), 1000);
}

let infoTimer: ReturnType<typeof setInterval> | null = null;

/** Turns hands mode off: lets go of anything held and stops every camera track. */
export function stopHands(message = "", status: HandsStatus = "off"): void {
  generation++;
  dom.run(router.release());
  halt();
  source?.stop();
  source = null;
  sim = null;
  if (infoTimer) clearInterval(infoTimer);
  infoTimer = null;
  for (const l of listeners) l(null);
  useHands.setState({ status, message, info: "" });
}

export function toggleHands(): void {
  const s = useHands.getState().status;
  if (s === "on" || s === "starting") stopHands();
  else void startHands();
}

// A tab hidden for a long time gives the camera back.
const HIDDEN_MS = 30_000;
let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (hiddenTimer) clearTimeout(hiddenTimer);
    hiddenTimer = null;
    if (document.hidden && useHands.getState().status === "on" && !useHands.getState().sim) {
      hiddenTimer = setTimeout(() => stopHands("Hands turned off while the tab was hidden. Turn them on again when you're back."), HIDDEN_MS);
    }
  });
  window.addEventListener("pagehide", () => source && stopHands());
}

/** A hand's pinch reading, finger count and the sign it is holding, for the ?sim state(). */
function readingOf(id: number) {
  const r = lastFrame?.readings.find((x) => x.id === id);
  const g = lastFrame?.signs.find((x) => x.id === id);
  return {
    gap: r ? Math.round(r.pinch.gap * 100) / 100 : null,
    in3d: r?.pinch.in3d ?? null,
    fist: r?.pinch.fist ?? null,
    fingers: r?.count ?? null,
    sign: g ? `${g.label} ${Math.round(g.k * 100)}%` : null,
  };
}

/** ?sim: the simulated hands are scripted from the console or a test runner. */
function exposeSim(s: SimHands): void {
  (window as unknown as { inkformHands: unknown }).inkformHands = {
    set: (i: number, h: Parameters<SimHands["set"]>[1]) => s.set(i, h),
    hide: (i: number) => s.hide(i),
    move: (i: number, to: Parameters<SimHands["move"]>[1], ms: number) => s.move(i, to, ms),
    path: (i: number, pts: [number, number][], ms: number, pinch?: boolean) => s.path(i, pts, ms, pinch),
    pinchAt: (i: number, x: number, y: number, ms?: number) => s.pinchAt(i, x, y, ms),
    /** where a pinch lands relative to where the open fingertip pointed */
    pinchOffset: (i = 0) => s.pinchOffset(i),
    wait: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    /** what the hands are doing right now: cursors, pinches, presses, dwell progress */
    state: () =>
      lastFrame?.cursors.map((c) => ({
        id: c.id,
        x: Math.round(c.p.x),
        y: Math.round(c.p.y),
        closed: c.closed,
        pressing: c.pressing,
        zooming: c.zooming,
        dwell: Math.round(c.dwell * 100) / 100,
        on: c.dwellTarget ? `${c.dwellTarget.kind}:${(c.dwellTarget.el as HTMLElement | null)?.getAttribute?.("aria-label") ?? (c.dwellTarget.el as HTMLElement | null)?.textContent?.trim().slice(0, 30) ?? ""}` : null,
        ...readingOf(c.id),
      })) ?? [],
    /** the last tool a finger sign picked, and how long ago (ms) */
    picked: () => (lastFrame?.picked ? { label: lastFrame.picked.label, ago: Math.round(performance.now() - lastFrame.picked.t) } : null),
  };
}
