/**
 * Simulated hands (open the app with ?sim): synthetic hands in 3D (synthetic.ts), seen the way the
 * camera and MediaPipe see them (21 points in the picture plus 21 world points in metres), fed
 * through the same registry, filter, mapping, gestures and router as the camera's, at a camera's
 * 30 frames a second with a little tracking noise. The camera is never started. Scripted from the
 * console or a test runner through `window.inkformHands`:
 *
 *   const h = window.inkformHands;
 *   h.set(0, { x: 500, y: 400 });                    // hand 0 open, index fingertip at (x, y)
 *   await h.move(0, { x: 700, y: 420, pinch: true }, 600);  // pinch and drag there over 0.6 s
 *   await h.path(0, [[700, 420], [760, 500]], 500);  // follow a line, pinched
 *   h.set(0, { x: 760, y: 500, pinch: false });     // let go
 *   await h.pinchAt(0, 300, 200);                    // aim the pinch itself at (300, 200) and close it
 *   h.set(0, { x: 500, y: 400, pose: "two" });      // show two fingers (a finger sign)
 *   h.set(0, { x: 500, y: 400, pose: "relaxed", yaw: -40, pitch: -60 }); // a hand turned to the camera
 *   h.hide(0);
 */
import { lm, TIP, type Landmarks, type Pt, type World } from "./geometry.ts";
import type { HandSource } from "./camera.ts";
import { pinchPoint } from "./gestures.ts";
import { camToScreen, HandRegistry, screenToCam, type TrackedHand } from "./registry.ts";
import { blendPose, poseHand, seen, turnHand, type Pose } from "./synthetic.ts";
import { CAM_W } from "./tracking.ts";

export interface SimHand {
  x: number;
  y: number;
  pinch: boolean;
  /** the hand's pose when not pinching (default "open": thumb out, ready to pinch) */
  pose?: Pose;
  /** turned about the vertical axis, then the horizontal one (degrees) */
  yaw?: number;
  pitch?: number;
  /** how closed the fingers are, 0..1: a pinch closes (and opens) over CLOSE_MS, as a real one does */
  k?: number;
}

/** Hand size in camera units' terms (1 ≈ 140 units wrist to knuckle; 0.9 is a hand at arm's length). */
const SIZE = 0.9;
const FRAME_MS = 33;
const CLOSE_MS = 150;

export class SimHands implements HandSource {
  camH = (CAM_W * 9) / 16;
  readonly registry = new HandRegistry();
  hands: (SimHand | null)[] = [null, null];
  /** tracking noise, camera units (and the same share of a hand in 3D) */
  noise = 0.6;
  private timer: ReturnType<typeof setInterval> | null = null;
  private seed = 1;

  start(): void {
    this.timer = setInterval(() => this.frame(), FRAME_MS);
  }

  private rand(): number {
    // small deterministic noise, so a run can be repeated
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647 - 0.5;
  }

  /**
   * The hand as the camera and the tracker report it: `lm`, 21 points in the picture (camera units),
   * placed so the index fingertip of its resting pose is at (x, y) (the palm stays put as the fingers
   * close or change), and `world`, the same hand in metres.
   */
  detect(i: number, h: SimHand): { lm: Landmarks; world: World } {
    const c = screenToCam({ x: h.x, y: h.y }, this.camH, innerWidth, innerHeight);
    const side = i === 0 ? 1 : -1;
    const k = h.k ?? (h.pinch ? 1 : 0);
    const rest = turnHand(poseHand(h.pose ?? "open", side), h.yaw, h.pitch);
    const now = k > 0 ? turnHand(blendPose(poseHand(h.pose ?? "open", side), poseHand("pinch", side), k), h.yaw, h.pitch) : rest;
    const anchor = lm(seen(rest, SIZE).image, TIP);
    const view = seen(now, SIZE);
    const n = this.noise;
    return {
      lm: view.image.map((p) => ({ x: p.x - anchor.x + c.x + this.rand() * n, y: p.y - anchor.y + c.y + this.rand() * n })),
      // noise of the same share of the hand in 3D
      world: view.world.map((p) => ({ x: p.x + this.rand() * n * 0.0006, y: p.y + this.rand() * n * 0.0006, z: p.z + this.rand() * n * 0.0006 })),
    };
  }

  /** Where the pinch lands, from where the open fingertip pointed (screen pixels): the index curls in as it closes. */
  pinchOffset(i = 0): Pt {
    const at = { x: innerWidth / 2, y: innerHeight / 2 };
    const cur = this.hands[i];
    const saved = this.noise;
    this.noise = 0;
    const shut = this.detect(i, { ...at, pinch: true, k: 1, pose: cur?.pose, yaw: cur?.yaw, pitch: cur?.pitch }).lm;
    this.noise = saved;
    const p = camToScreen(pinchPoint(shut), this.camH, innerWidth, innerHeight);
    return { x: p.x - at.x, y: p.y - at.y };
  }

  /** Moves hand `i`, open, to where its pinch will land on (x, y), and closes it there. Resolves once it has settled. */
  async pinchAt(i: number, x: number, y: number, ms = 400): Promise<void> {
    const off = this.pinchOffset(i);
    await this.move(i, { x: x - off.x, y: y - off.y, pinch: false }, ms);
    await new Promise((r) => setTimeout(r, 250));
    this.set(i, { x: x - off.x, y: y - off.y, pinch: true });
    await new Promise((r) => setTimeout(r, 400));
  }

  private frame(): void {
    for (const h of this.hands) {
      if (!h) continue;
      const step = FRAME_MS / CLOSE_MS;
      h.k = Math.min(1, Math.max(0, (h.k ?? (h.pinch ? 1 : 0)) + (h.pinch ? step : -step)));
    }
    const lms: Landmarks[] = [],
      worlds: World[] = [];
    this.hands.forEach((h, i) => {
      if (!h) return;
      const d = this.detect(i, h);
      lms.push(d.lm);
      worlds.push(d.world);
    });
    this.registry.update(lms, performance.now(), worlds);
  }

  view(now: number): TrackedHand[] {
    return this.registry.view(now);
  }

  info(): string {
    return "simulated hands";
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.registry.clear();
  }

  // ---------------------------------------------------------------- scripting

  /** Places hand `i`. Pose and angle stay as they were unless given. */
  set(i: number, h: Partial<SimHand> & Pt): void {
    const cur = this.hands[i];
    const pinch = h.pinch ?? cur?.pinch ?? false;
    this.hands[i] = {
      x: h.x,
      y: h.y,
      pinch,
      pose: h.pose ?? cur?.pose ?? "open",
      yaw: h.yaw ?? cur?.yaw ?? 0,
      pitch: h.pitch ?? cur?.pitch ?? 0,
      k: cur?.k ?? (pinch ? 1 : 0),
    };
  }

  hide(i: number): void {
    this.hands[i] = null;
  }

  /** Moves hand `i` to `to` over `ms`, in a straight line. `to.pinch` (and pose, angle) apply from the start. */
  move(i: number, to: Partial<SimHand> & Pt, ms: number): Promise<void> {
    const from = this.hands[i] ?? { ...to, pinch: false };
    const { x: _x, y: _y, ...rest } = to;
    return this.animate(ms, (k) => this.set(i, { ...rest, x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k }));
  }

  /** Moves hand `i` along a polyline over `ms` (pinched unless told otherwise). */
  path(i: number, pts: [number, number][], ms: number, pinch = true): Promise<void> {
    if (pts.length < 2) return Promise.resolve();
    const segs = pts.slice(1).map((p, k) => Math.hypot(p[0] - pts[k]![0], p[1] - pts[k]![1]));
    const total = segs.reduce((a, b) => a + b, 0) || 1;
    return this.animate(ms, (k) => {
      let d = k * total,
        s = 0;
      while (s < segs.length - 1 && d > segs[s]!) d -= segs[s++]!;
      const a = pts[s]!,
        b = pts[s + 1]!;
      const t = segs[s] ? Math.min(1, d / segs[s]!) : 1;
      this.set(i, { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, pinch });
    });
  }

  private animate(ms: number, step: (k: number) => void): Promise<void> {
    const t0 = performance.now();
    return new Promise((resolve) => {
      const tick = () => {
        const k = Math.min(1, (performance.now() - t0) / Math.max(1, ms));
        step(k);
        if (k < 1) setTimeout(tick, 8);
        else resolve();
      };
      tick();
    });
  }
}
