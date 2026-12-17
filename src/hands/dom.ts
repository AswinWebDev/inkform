/**
 * Carries the router's actions out on the page. The draw pad registers itself as a surface and
 * gets the same down / move / up calls the mouse gives it. Everything else (the 3D view, Move,
 * OpenUI dials and sliders, menus) gets real DOM pointer events at the hand's position, with a
 * pointer id of its own, so the existing handlers run unchanged.
 */
import { navigateView } from "../viewport/registry.ts";
import type { Pt } from "./geometry.ts";
import { NONE, type Action, type Target } from "./router.ts";

/**
 * Pointer ids for hands: HAND_POINTER + the hand's id. Browsers number the mouse 1 and count touches
 * and pens up from 2, so a range near the top of the 32-bit id space is never a real pointer, however
 * long the page has been open.
 */
const HAND_POINTER = 0x3f000000;
const isHandPointer = (id: number) => id >= HAND_POINTER && id < HAND_POINTER + 0x100000;

// ------------------------------------------------------------------ surfaces

export interface Surface {
  el: Element;
  down(p: Pt): void;
  /** `pressed`: the pinch is closed (false: the hand hovers) */
  move(p: Pt, pressed: boolean): void;
  up(p: Pt): void;
  /** a pinch held still */
  hold?(p: Pt): void;
}

const surfaces = new Set<Surface>();

/** A drawing surface takes hand input directly. Returns the unregister function. */
export function registerSurface(s: Surface): () => void {
  surfaces.add(s);
  return () => surfaces.delete(s);
}

// ------------------------------------------------------------------ finger signs

/**
 * What finger signs do where the hands are. The draw pad registers one while it is open (1 pen,
 * 2 eraser, ...); the newest registered handler is used, and with none the 3D view's (controller.ts).
 */
export interface SignHandler {
  /** what showing `count` fingers would pick here, or null when it means nothing here */
  label(count: number): string | null;
  /** the count for what is picked now (the current tool), or null when no count names it */
  current(): number | null;
  /** pick it */
  apply(count: number): void;
  /** the button that stands for it, to flash */
  button?(count: number): Element | null;
}

const signHandlers: SignHandler[] = [];

/** Finger signs act through this handler while it is registered. Returns the unregister function. */
export function registerSigns(h: SignHandler): () => void {
  signHandlers.push(h);
  return () => {
    const i = signHandlers.lastIndexOf(h);
    if (i >= 0) signHandlers.splice(i, 1);
  };
}

export const activeSigns = (): SignHandler | null => signHandlers[signHandlers.length - 1] ?? null;

// ------------------------------------------------------------------ what is under a point

const PRESSABLE =
  'button, a[href], summary, label, select, input[type="checkbox"], input[type="radio"], input[type="color"], input[type="file"], [role="button"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="option"], [role="switch"], [role="checkbox"], [data-dwell]';
const FIELD = 'textarea, [contenteditable="true"], input:not([type]), input[type="text"], input[type="search"], input[type="number"], input[type="email"], input[type="url"]';

function disabled(el: Element): boolean {
  return (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true" || !!el.closest("fieldset:disabled");
}

function scroller(el: Element | null): Element | null {
  for (let e = el; e && e !== document.body; e = e.parentElement) {
    const s = getComputedStyle(e);
    if ((/(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 1) || (/(auto|scroll)/.test(s.overflowX) && e.scrollWidth > e.clientWidth + 1)) return e;
  }
  return null;
}

/** The part the 3D view's pointer is over (set by the view's own hover handling). */
let sceneHover: () => string | null = () => null;
export function setSceneHover(f: () => string | null) {
  sceneHover = f;
}

function classify(el: Element | null, forPress: boolean): Target<Element> {
  if (!el) return NONE;
  for (const s of surfaces) if (s.el === el || s.el.contains(el)) return { kind: "surface", el: s.el };
  if (el.tagName === "CANVAS" && el.closest(".viewport")) return { kind: "scene", el, part: sceneHover() };
  const range = el.closest('input[type="range"]');
  if (range) return disabled(range) ? NONE : { kind: "slider", el: range };
  const dial = el.closest('[role="slider"]');
  if (dial) return { kind: "pointer", el: dial };
  const field = el.closest(FIELD);
  if (field) return disabled(field) ? NONE : { kind: "field", el: field };
  const press = el.closest(PRESSABLE);
  if (press) return disabled(press) ? NONE : { kind: "press", el: press };
  if (forPress) {
    const sc = scroller(el);
    if (sc) return { kind: "scroll", el: sc };
  }
  return NONE;
}

/** What the hand would act on at `p` (client pixels). A button within 8 px counts when nothing is under it. */
export function probe(p: Pt, forPress: boolean): Target<Element> {
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight ? null : document.elementFromPoint(x, y));
  const t = classify(at(p.x, p.y), forPress);
  if (t.kind !== "none" && t.kind !== "scroll") return t;
  for (const [dx, dy] of [
    [8, 0],
    [-8, 0],
    [0, 8],
    [0, -8],
  ] as const) {
    const n = classify(at(p.x + dx, p.y + dy), false);
    if (n.kind === "press") return n;
  }
  return t;
}

// ------------------------------------------------------------------ pointer capture for hand pointers

/** Elements that asked to capture a hand pointer (the real API would throw: no such pointer exists). */
const captured = new Map<number, Element>();
let patched = false;

/** Lets page code call setPointerCapture with a hand's pointer id, as it does for the mouse. Mouse, pen and touch ids are untouched. */
export function patchPointerCapture() {
  if (patched) return;
  patched = true;
  const proto = Element.prototype;
  const set = proto.setPointerCapture,
    release = proto.releasePointerCapture,
    has = proto.hasPointerCapture;
  proto.setPointerCapture = function (this: Element, id: number) {
    if (isHandPointer(id)) return void captured.set(id, this);
    return set.call(this, id);
  };
  proto.releasePointerCapture = function (this: Element, id: number) {
    if (isHandPointer(id)) return void (captured.get(id) === this && captured.delete(id));
    return release.call(this, id);
  };
  proto.hasPointerCapture = function (this: Element, id: number) {
    if (isHandPointer(id)) return captured.get(id) === this;
    return has.call(this, id);
  };
}

/**
 * offsetX / offsetY of a synthetic event, measured from the element it is sent to. Chrome computes
 * them wrongly for untrusted events on a high-density screen (half the real value was seen), and the
 * 3D view hit-tests with them, so they are set here explicitly.
 */
function withOffsets<T extends MouseEvent>(ev: T, el: Element, p: Pt): T {
  const r = el.getBoundingClientRect();
  Object.defineProperty(ev, "offsetX", { value: p.x - r.left });
  Object.defineProperty(ev, "offsetY", { value: p.y - r.top });
  return ev;
}

function pointer(type: string, el: Element, p: Pt, hand: number, pressed: boolean): void {
  const down = type === "pointerdown",
    up = type === "pointerup" || type === "pointercancel";
  el.dispatchEvent(
    withOffsets(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: p.x,
        clientY: p.y,
        screenX: p.x,
        screenY: p.y,
        pointerId: HAND_POINTER + hand,
        // CameraControls orbits on a left "mouse" drag; ObjectNode keeps its no-orbit-while-dragging rule for mice
        pointerType: "mouse",
        isPrimary: true,
        button: down || up ? 0 : -1,
        buttons: pressed && !up ? 1 : 0,
        pressure: pressed && !up ? 0.5 : 0,
        width: 1,
        height: 1,
      }),
      el,
      p,
    ),
  );
}

function click(el: Element, p: Pt): void {
  el.dispatchEvent(
    withOffsets(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: p.x,
        clientY: p.y,
        button: 0,
        detail: 1,
      }),
      el,
      p,
    ),
  );
}

/** Presses a button, chip, menu item or checkbox the way a click does. */
function activate(el: Element, p: Pt, hand: number): void {
  pointer("pointerdown", el, p, hand, true);
  pointer("pointerup", el, p, hand, false);
  if (el instanceof HTMLElement) el.click();
  else click(el, p);
}

/** Sets a range input's value the way dragging its thumb does (React sees an input event). */
function setRange(el: HTMLInputElement, v: number): void {
  const min = Number(el.min || 0),
    max = Number(el.max || 100);
  const step = el.step && el.step !== "any" ? Number(el.step) : 0;
  let x = Math.min(max, Math.max(min, v));
  if (step > 0) x = min + Math.round((x - min) / step) * step;
  const text = String(Math.round(x * 1e6) / 1e6);
  if (el.value === text) return;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

// ------------------------------------------------------------------ carrying actions out

/** A slider ignores this much travel (pixels) before it follows the pinch. */
const SLIDER_DEAD_PX = 12;

interface Held {
  target: Target<Element>;
  /** a slider: its value and where the pinch was when it closed */
  from?: { value: number; x: number };
  /** a scrolling panel: its scroll and where the pinch was */
  scroll?: { left: number; top: number; p: Pt };
}

export class DomHands {
  private held = new Map<number, Held>();
  /** The element and moment of the last press, for the overlay's flash. */
  flash: { el: Element; at: number } | null = null;

  run(actions: readonly Action<Element>[]): void {
    for (const a of actions) {
      try {
        this.one(a);
      } catch (err) {
        console.warn("[hands]", a.type, err);
      }
    }
  }

  private surface(el: Element | null): Surface | undefined {
    for (const s of surfaces) if (s.el === el) return s;
    return undefined;
  }

  private one(a: Action<Element>): void {
    if (a.type === "nav") {
      // the same scale as dragging the view with the mouse (CameraControls: a full turn per view height);
      // turning the hands clockwise turns the view as dragging to the right does
      const h = document.querySelector(".viewport canvas")?.getBoundingClientRect().height || innerHeight;
      navigateView({ zoom: a.zoom, azimuth: (-2 * Math.PI * a.dx) / h - a.twist, polar: (-2 * Math.PI * a.dy) / h });
      return;
    }
    const t = a.target;
    const el = t.el;
    if (!el) return;
    switch (a.type) {
      case "hover":
        if (t.kind === "surface") this.surface(el)?.move(a.p, false);
        else if (t.kind === "scene") pointer("pointermove", el, a.p, a.hand, false);
        return;
      case "down": {
        const held: Held = { target: t };
        this.held.set(a.hand, held);
        if (t.kind === "surface") this.surface(el)?.down(a.p);
        else if (t.kind === "scene" || t.kind === "pointer" || t.kind === "press") pointer("pointerdown", el, a.p, a.hand, true);
        else if (t.kind === "slider") {
          pointer("pointerdown", el, a.p, a.hand, true);
          held.from = {
            value: Number((el as HTMLInputElement).value),
            x: a.p.x,
          };
        } else if (t.kind === "scroll") held.scroll = { left: el.scrollLeft, top: el.scrollTop, p: a.p };
        return;
      }
      case "move": {
        const held = this.held.get(a.hand);
        if (t.kind === "surface") this.surface(el)?.move(a.p, true);
        else if (t.kind === "scene" || t.kind === "pointer") pointer("pointermove", captured.get(HAND_POINTER + a.hand) ?? el, a.p, a.hand, true);
        else if (t.kind === "slider" && held?.from) {
          // relative, with a small dead zone: the value follows the pinch's travel, and closing the
          // pinch (the point between the fingers slides as they squeeze) never nudges it
          const input = el as HTMLInputElement;
          const r = input.getBoundingClientRect();
          const span = Number(input.max || 100) - Number(input.min || 0);
          const dx = a.p.x - held.from.x;
          const travel = Math.abs(dx) <= SLIDER_DEAD_PX ? 0 : dx - Math.sign(dx) * SLIDER_DEAD_PX;
          setRange(input, held.from.value + (travel / Math.max(40, r.width)) * span);
        } else if (t.kind === "scroll" && held?.scroll) {
          el.scrollLeft = held.scroll.left - (a.p.x - held.scroll.p.x);
          el.scrollTop = held.scroll.top - (a.p.y - held.scroll.p.y);
        }
        return;
      }
      case "up": {
        this.held.delete(a.hand);
        if (t.kind === "surface") this.surface(el)?.up(a.p);
        else if (t.kind === "scene" || t.kind === "pointer" || t.kind === "slider") {
          const to = captured.get(HAND_POINTER + a.hand) ?? el;
          pointer("pointerup", to, a.p, a.hand, false);
          captured.delete(HAND_POINTER + a.hand);
          if (a.tap && t.kind === "scene") click(el, a.p);
        } else if (t.kind === "press") {
          pointer("pointerup", el, a.p, a.hand, false);
          if (a.tap) {
            if (el instanceof HTMLElement) el.click();
            this.flash = { el, at: performance.now() };
          }
        } else if (t.kind === "field" && a.tap) (el as HTMLElement).focus();
        return;
      }
      case "hold":
        if (t.kind === "surface") this.surface(el)?.hold?.(a.p);
        return;
      case "press":
        this.flash = { el, at: performance.now() };
        if (t.kind === "field") (el as HTMLElement).focus();
        else if (t.kind === "press") activate(el, a.p, a.hand);
        else if (t.kind === "scene") {
          // a tap on the part under the fingertip: what a mouse click on it does
          pointer("pointerdown", el, a.p, a.hand, true);
          pointer("pointerup", captured.get(HAND_POINTER + a.hand) ?? el, a.p, a.hand, false);
          captured.delete(HAND_POINTER + a.hand);
          click(el, a.p);
        }
        return;
    }
  }
}
