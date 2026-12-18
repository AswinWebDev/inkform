/**
 * Hands mode (src/hands): filtering, hand identity, mapping, pinch, dwell and the router, on
 * synthetic landmarks. No camera, no browser. Run: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cameraError, CameraHands } from "../src/hands/camera.ts";
import { dist, handScale, handScale3, lm, palmCenter, pinchHand, pointHand, TIP, uprightHand, type Landmarks, type Pt } from "../src/hands/geometry.ts";
import { cursorPoint, Dwell, DWELL, indexReach3, PINCH, PinchCursor, PinchHold, pinchGap, pinchGap3, pinchPoint, PinchReader, SETTLE } from "../src/hands/gestures.ts";
import type { Pt3, World } from "../src/hands/geometry.ts";
import { camToScreen, COAST_MS, CONFIRM_FRAMES, fromCamera, HandRegistry, inPlay, REACH_GAIN, screenToCam } from "../src/hands/registry.ts";
import { HandRouter, NAV, NONE, type Action, type HandIn, type Target } from "../src/hands/router.ts";
import { fingerMask, fingersUp, SIGN, SignReader, thumbIn, thumbTucked } from "../src/hands/signs.ts";
import { jointedHand, poseHand, seen, turnHand, type FingerJoints, type Pose } from "../src/hands/synthetic.ts";
import { CAM_W, HandFilter } from "../src/hands/tracking.ts";

const CAM_H = (CAM_W * 9) / 16;
/** deterministic noise in [-0.5, 0.5) */
function noise(seed = 7) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647), s / 2147483647 - 0.5);
}
const jitter = (h: Landmarks, r: () => number, amp: number) => h.map((p) => ({ x: p.x + r() * amp, y: p.y + r() * amp }));

// ---------------------------------------------------------------------------- geometry

test("synthetic hands: pointing puts the fingertip at the point, pinching puts the pinch there", () => {
  const p = pointHand(400, 300);
  assert.ok(dist(lm(p, TIP), { x: 400, y: 300 }) < 1e-9);
  const c = pinchHand(500, 200, true);
  assert.ok(dist(pinchPoint(c), { x: 500, y: 200 }) < 1e-9);
  assert.ok(Math.abs(handScale(uprightHand(0, 0, 1, 1)) - 140.2) < 1);
});

// ---------------------------------------------------------------------------- filter

test("One Euro filter: a still, trembling hand is steadier than the raw detections", () => {
  const f = new HandFilter();
  const r = noise(3);
  let rawSpread = 0,
    outSpread = 0,
    n = 0;
  const base = uprightHand(800, 450);
  for (let i = 0; i < 120; i++) {
    const raw = jitter(base, r, 8);
    const out = f.filter(raw, i * 33);
    if (i > 20) {
      rawSpread += dist(lm(raw, TIP), lm(base, TIP));
      outSpread += dist(lm(out, TIP), lm(base, TIP));
      n++;
    }
  }
  assert.ok(outSpread / n < (rawSpread / n) * 0.5, `filtered ${outSpread / n} vs raw ${rawSpread / n}`);
});

test("One Euro filter: a fast hand is followed closely (little lag)", () => {
  const f = new HandFilter();
  let out: Landmarks = [];
  // 1200 units a second (about three quarters of the picture per second), 30 fps
  for (let i = 0; i < 30; i++) out = f.filter(uprightHand(200 + i * 40, 450), i * 33);
  const lag = 200 + 29 * 40 - palmCenter(out).x;
  assert.ok(lag < 40, `lag ${lag} units`);
  assert.ok(f.velocity.x > 900, `velocity ${f.velocity.x}`);
});

test("the filter keeps the hand's shape: every landmark moves by the same share", () => {
  const f = new HandFilter();
  f.filter(uprightHand(500, 400), 0);
  const out = f.filter(uprightHand(600, 400), 33);
  const moved = out.map((p, i) => p.x - lm(uprightHand(500, 400), i).x);
  for (const m of moved) assert.ok(Math.abs(m - moved[0]!) < 1e-9);
});

// ---------------------------------------------------------------------------- registry

test("a new hand shows only after 3 frames; a glimpse never shows", () => {
  const reg = new HandRegistry();
  const h = uprightHand(800, 450);
  reg.update([h], 0);
  reg.update([h], 33);
  assert.equal(reg.view(40).length, 0);
  reg.update([h], 66);
  assert.equal(reg.view(70).length, 1);
  // a glimpse: one frame, then gone
  const g = new HandRegistry();
  g.update([h], 0);
  g.update([], 33);
  assert.equal(g.hands.length, 0);
  assert.equal(CONFIRM_FRAMES, 3);
});

test("a lost hand coasts for a moment (a dropped frame never lifts the pen), then goes", () => {
  const reg = new HandRegistry();
  const h = uprightHand(800, 450);
  for (let i = 0; i < 5; i++) reg.update([h], i * 33);
  const last = 4 * 33;
  reg.update([], last + 33);
  assert.equal(reg.view(last + 40).length, 1, "one dropped frame keeps the hand");
  reg.update([], last + 200);
  assert.equal(reg.view(last + 200).length, 1);
  reg.update([], last + COAST_MS + 10);
  assert.equal(reg.view(last + COAST_MS + 10).length, 0);
});

test("two hands keep their ids when they cross", () => {
  const reg = new HandRegistry();
  let a = 0,
    b = 0;
  for (let i = 0; i <= 30; i++) {
    const x1 = 500 + i * 20,
      x2 = 1100 - i * 20;
    const hands = reg.update([uprightHand(x1, 450, 1), uprightHand(x2, 470, -1)], i * 33);
    if (i === 3) {
      a = hands.find((h) => palmCenter(h.lm).x < 800)!.id;
      b = hands.find((h) => palmCenter(h.lm).x > 800)!.id;
    }
  }
  const end = reg.view(30 * 33);
  assert.ok(palmCenter(end.find((h) => h.id === a)!.lm).x > 1000, "hand a ended on the right");
  assert.ok(palmCenter(end.find((h) => h.id === b)!.lm).x < 600, "hand b ended on the left");
});

// ---------------------------------------------------------------------------- mapping

test("mapping mirrors once, cover-fits and magnifies about the centre; screenToCam is its inverse", () => {
  // the person's right (camera's left, nx small) appears on the right of the screen
  assert.ok(fromCamera(0.1, 0.5, CAM_H).x > CAM_W / 2);
  const sw = 1280,
    sh = 800;
  const centre = camToScreen({ x: CAM_W / 2, y: CAM_H / 2 }, CAM_H, sw, sh);
  assert.ok(Math.abs(centre.x - sw / 2) < 1e-9 && Math.abs(centre.y - sh / 2) < 1e-9);
  for (const p of [{ x: 100, y: 120 }, { x: 1500, y: 800 }, { x: 800, y: 10 }]) {
    const back = screenToCam(camToScreen(p, CAM_H, sw, sh), CAM_H, sw, sh);
    assert.ok(dist(back, p) < 1e-6);
  }
  // the screen's corners are reached without the hand leaving the picture
  const corner = screenToCam({ x: 0, y: 0 }, CAM_H, sw, sh);
  assert.ok(corner.x > 0 && corner.y > 0, `corner at ${JSON.stringify(corner)}`);
  // a portrait screen (phone) still covers: the picture is cropped, never letterboxed
  const tall = screenToCam({ x: 0, y: 0 }, CAM_H, 400, 800);
  assert.ok(tall.y >= 0 && tall.x > 0);
  assert.equal(REACH_GAIN, 1.18);
});

test("a hand resting at the bottom edge is not in play; one pointing at the bottom row of buttons is", () => {
  assert.ok(inPlay(uprightHand(600, 500), 800));
  // pointing at a button 40 px above the bottom: the palm is below the screen, the fingertip on it
  const reaching = pointHand(600, 760);
  assert.ok(palmCenter(reaching).y > 800 * 1.06);
  assert.ok(inPlay(reaching, 800));
  // fingers peeking up at the bottom edge, the hand resting below: ignored
  const resting = uprightHand(600, 960);
  assert.ok(lm(resting, TIP).y < 800 && !inPlay(resting, 800));
  // a hand lying flat (fingers sideways) just below the screen: ignored
  const flat = uprightHand(0, 0).map((p) => ({ x: 600 + p.y, y: 870 - p.x * 0.3 }));
  assert.ok(!inPlay(flat, 800));
});

// ---------------------------------------------------------------------------- pinch

test("pinch: closes below 0.33 hand scales, opens above 0.5, and holds in between (no flicker)", () => {
  const r = new PinchReader();
  const withGap = (gap: number, size = 1): Landmarks => {
    const h = uprightHand(0, 0, 1, size);
    const s = handScale(h);
    const t = lm(h, TIP);
    h[4] = { x: t.x - gap * s, y: t.y };
    return h;
  };
  // (from the picture, no 3D): each reading held long enough to count
  let t = 0;
  const read = (gap: number, size = 1) => {
    r.update([{ id: 1, lm: withGap(gap, size) }], (t += 10));
    return r.update([{ id: 1, lm: withGap(gap, size) }], (t += 150)).get(1)!.closed;
  };
  assert.equal(read(0.6), false);
  assert.equal(read(0.4), false, "between the thresholds an open pinch stays open");
  assert.equal(read(0.3), true);
  assert.equal(read(0.45), true, "between the thresholds a closed pinch stays closed");
  assert.equal(read(0.52), false);
  // the same gestures far from the camera (a small hand) read the same
  assert.equal(read(0.3, 0.4), true);
  assert.equal(read(0.45, 0.4), true);
  assert.equal(read(0.52, 0.4), false);
  assert.ok(pinchGap(pinchHand(0, 0, true)) < PINCH.close);
  assert.ok(pinchGap(pinchHand(0, 0, false)) > PINCH.open);
  assert.ok(pinchGap(pointHand(0, 0)) > PINCH.apart);
});

test("the cursor is the fingertip when pointing and slides to the pinch point as it closes, with no jump", () => {
  const p = pointHand(300, 300);
  assert.ok(dist(cursorPoint(p, false), lm(p, TIP)) < 1e-9);
  const h = uprightHand(0, 0);
  const s = handScale(h);
  const t = lm(h, TIP);
  h[4] = { x: t.x - (PINCH.close + 1e-6) * s, y: t.y };
  const open = cursorPoint(h, false);
  const closed = cursorPoint(h, true);
  assert.ok(dist(open, closed) < 0.01, "at the moment the pinch closes the dot does not move");
  assert.ok(dist(closed, pinchPoint(h)) < 1e-9);
});

test("while pinched, the pen follows the hand, not the fingers: squeezing or letting go never hooks a stroke", () => {
  const pc = new PinchCursor();
  const h = uprightHand(400, 400);
  const s = handScale(h);
  const t = lm(h, TIP);
  const withThumb = (gap: number, dx = 0) => {
    const x = h.map((p) => ({ x: p.x + dx, y: p.y }));
    x[4] = { x: t.x + dx - gap * s, y: t.y };
    return x;
  };
  const start = pc.update(1, withThumb(0.3), true);
  // squeezing harder, then starting to let go (still closed: gap below 0.5)
  assert.ok(dist(pc.update(1, withThumb(0.05), true), start) < 1e-9);
  assert.ok(dist(pc.update(1, withThumb(0.48), true), start) < 1e-9);
  // the index finger curling down to the thumb, or straightening again: still put
  const curled = withThumb(0.2);
  curled[7] = { x: curled[7]!.x - 20, y: curled[7]!.y + 30 };
  curled[8] = { x: curled[8]!.x - 30, y: curled[8]!.y + 60 };
  assert.ok(dist(pc.update(1, curled, true), start) < 1e-9);
  // a real pinch closing and opening (the author's synthetic pinch poses): the pen does not move
  const pc2 = new PinchCursor();
  const open = pinchHand(300, 300, false),
    shut = pinchHand(0, 0, true);
  const o = palmCenter(open),
    c = palmCenter(shut);
  const shutHere = shut.map((p) => ({ x: p.x + o.x - c.x, y: p.y + o.y - c.y }));
  const blend = (k: number) => open.map((p, j) => ({ x: p.x + (shutHere[j]!.x - p.x) * k, y: p.y + (shutHere[j]!.y - p.y) * k }));
  const p0 = pc2.update(1, blend(0.7), true);
  for (const k of [0.8, 1, 0.9, 0.7, 0.6]) assert.ok(dist(pc2.update(1, blend(k), true), p0) < 1e-9);
  // the whole hand moves 50 px: so does the pen
  assert.ok(Math.abs(pc.update(1, withThumb(0.3, 50), true).x - (start.x + 50)) < 1e-9);
  // open again: back to the fingertip cursor
  assert.ok(dist(pc.update(1, withThumb(0.9), false), cursorPoint(withThumb(0.9), false)) < 1e-9);
});

// ---------------------------------------------------------------------------- dwell, hold

test("dwell: holding still presses once after 0.9 s; the hand must leave before it presses again", () => {
  const d = new Dwell<string>();
  assert.equal(d.update(1, "undo", 0).fired, false);
  assert.ok(Math.abs(d.update(1, "undo", 450).progress - 0.5) < 1e-9);
  assert.equal(d.update(1, "undo", DWELL.holdMs - 1).fired, false);
  assert.equal(d.update(1, "undo", DWELL.holdMs).fired, true);
  // staying on the same button: no repeat, however long
  assert.equal(d.update(1, "undo", 5000).fired, false);
  assert.equal(d.update(1, "undo", 5000).progress, 0);
  // moving off and back on: it can press again
  d.update(1, null, 5100);
  d.update(1, "undo", 5200);
  assert.equal(d.update(1, "undo", 5200 + DWELL.holdMs).fired, true);
  // right after a press, another button waits out the cooldown first
  d.update(1, "redo", 6200);
  assert.equal(d.update(1, "redo", 6200 + DWELL.holdMs).fired, false);
  assert.equal(d.update(1, "redo", 6100 + DWELL.cooldownMs + DWELL.holdMs + 1).fired, true);
  // each hand presses its own button
  const two = new Dwell<string>();
  two.update(1, "a", 0);
  two.update(2, "b", 0);
  assert.ok(two.update(1, "a", 900).fired && two.update(2, "b", 900).fired);
});

test("a pinch held still for 0.9 s is a hold, once; moving restarts it", () => {
  const h = new PinchHold();
  assert.equal(h.update(true, { x: 0, y: 0 }, 100, 0), false);
  assert.equal(h.update(true, { x: 5, y: 5 }, 100, 500), false);
  assert.equal(h.update(true, { x: 50, y: 0 }, 100, 800), false, "moved more than 0.2 hand scales: starts again");
  assert.equal(h.update(true, { x: 52, y: 0 }, 100, 1600), false);
  assert.equal(h.update(true, { x: 52, y: 0 }, 100, 1700), true);
  assert.equal(h.update(true, { x: 52, y: 0 }, 100, 3000), false);
});

// ---------------------------------------------------------------------------- router

type El = { name: string };
const PAD: El = { name: "pad" },
  VIEW: El = { name: "view" },
  UNDO: El = { name: "undo" },
  SLIDER: El = { name: "slider" };
/** A page: the pad on the left (x < 500), the 3D view on the right, an Undo button at the top left, a slider at the bottom right. */
const page = (part: string | null = null) => (p: Pt): Target<El> => {
  if (p.y < 50 && p.x < 100) return { kind: "press", el: UNDO };
  if (p.y > 700 && p.x > 900) return { kind: "slider", el: SLIDER };
  if (p.x < 500) return { kind: "surface", el: PAD };
  return { kind: "scene", el: VIEW, part };
};
const hand = (id: number, x: number, y: number, closed: boolean): HandIn => ({ id, tip: { x, y }, cursor: { x, y }, closed, scale: 120 });
const types = (a: Action<El>[]) => a.map((x) => x.type);

test("router: a pinch draws on the pad: down, moves, up, the same calls as a pointer", () => {
  const r = new HandRouter<El>();
  const probe = page();
  assert.deepEqual(types(r.step([hand(1, 200, 200, false)], probe, 0).actions), ["hover"]);
  // the pinch settles first (the fingers keep squeezing for a moment after they touch)...
  assert.deepEqual(types(r.step([hand(1, 200, 200, true)], probe, 16).actions), []);
  assert.deepEqual(types(r.step([hand(1, 201, 203, true)], probe, 66).actions), []);
  // ...then the pen goes down where it settled
  const down = r.step([hand(1, 200, 200, true)], probe, 16 + SETTLE.ms).actions;
  assert.deepEqual(types(down), ["down"]);
  assert.equal(down[0]!.type === "down" && down[0]!.target.el, PAD);
  assert.deepEqual(types(r.step([hand(1, 220, 210, true)], probe, 33).actions), ["move"]);
  // a pinch that leaves the pad keeps drawing there (like pointer capture)
  const out = r.step([hand(1, 600, 210, true)], probe, 50).actions;
  assert.deepEqual(types(out), ["move"]);
  assert.equal(out[0]!.type === "move" && out[0]!.target.el, PAD);
  assert.deepEqual(types(r.step([hand(1, 600, 210, false)], probe, 66).actions), ["up"]);
  // and the open hand hovers again from the next frame
  assert.deepEqual(types(r.step([hand(1, 300, 210, false)], probe, 83).actions), ["hover"]);
});

test("router: only one hand presses at a time; the other's pinch waits until it opens", () => {
  const r = new HandRouter<El>();
  const probe = page();
  r.step([hand(1, 200, 200, false), hand(2, 300, 300, false)], probe, 0);
  r.step([hand(1, 200, 200, true), hand(2, 300, 300, false)], probe, 16);
  // a deliberate move presses at once, where the pinch closed, then follows
  const moved = r.step([hand(1, 260, 200, true), hand(2, 300, 300, false)], probe, 24).actions;
  assert.deepEqual(types(moved), ["down", "move"]);
  assert.ok(moved[0]!.type === "down" && moved[0]!.p.x === 200);
  const both = r.step([hand(1, 210, 200, true), hand(2, 300, 300, true)], probe, 33).actions;
  assert.deepEqual(types(both), ["move"], "the second pinch does nothing");
  // the first lets go; the second, still closed, does not suddenly start pressing
  assert.deepEqual(types(r.step([hand(1, 210, 200, false), hand(2, 300, 300, true)], probe, 50).actions), ["up"]);
  assert.deepEqual(types(r.step([hand(1, 210, 200, false), hand(2, 310, 300, true)], probe, 66).actions), ["hover"]);
});

test("router: two hands pinching over the 3D view zoom by how far apart they move", () => {
  const r = new HandRouter<El>();
  const probe = page();
  r.step([hand(1, 600, 400, false), hand(2, 800, 400, false)], probe, 0);
  // one hand pinches first: it starts orbiting
  r.step([hand(1, 600, 400, true), hand(2, 800, 400, false)], probe, 16);
  assert.deepEqual(types(r.step([hand(1, 600, 400, true), hand(2, 800, 400, false)], probe, 20 + SETTLE.ms).actions), ["down"]);
  // the second pinches: the orbit is let go and a zoom begins
  const start = r.step([hand(1, 600, 400, true), hand(2, 800, 400, true)], probe, 133);
  assert.deepEqual(types(start.actions), ["up"]);
  assert.ok(start.cursors.every((c) => c.zooming));
  const z = r.step([hand(1, 550, 400, true), hand(2, 850, 400, true)], probe, 150).actions;
  assert.equal(z.length, 1);
  // spreading apart is a zoom only: the hands neither turned nor moved together
  assert.ok(z[0]!.type === "nav" && Math.abs(z[0]!.zoom - 1.5) < 1e-9 && z[0]!.twist === 0 && z[0]!.dx === 0 && z[0]!.dy === 0);
  // one hand opens: the zoom ends, and the other must open before it can orbit
  assert.deepEqual(types(r.step([hand(1, 550, 400, false), hand(2, 850, 400, true)], probe, 166).actions), ["hover"]);
  assert.deepEqual(types(r.step([hand(1, 550, 400, false), hand(2, 870, 400, true)], probe, 400).actions), ["hover"]);
});

test("router: holding the fingertip still on a button presses it; a quick pinch on it presses it too", () => {
  const r = new HandRouter<El>();
  const probe = page();
  let pressed = 0;
  for (let t = 0; t <= 1000; t += 16) {
    const res = r.step([hand(1, 40, 20, false)], probe, t);
    pressed += res.actions.filter((a) => a.type === "press").length;
    if (t === 448) assert.ok(Math.abs(res.cursors[0]!.dwell - 0.5) < 0.02);
  }
  assert.equal(pressed, 1);
  // a quick pinch: pressed on release, over the same button
  const q = new HandRouter<El>();
  q.step([hand(1, 40, 20, false)], probe, 0);
  q.step([hand(1, 40, 20, true)], probe, 16);
  const up = q.step([hand(1, 42, 22, false)], probe, 120).actions.find((a) => a.type === "up");
  assert.ok(up && up.type === "up" && up.tap && up.target.el === UNDO);
  // dragged somewhere else before letting go: not pressed
  const m = new HandRouter<El>();
  m.step([hand(1, 40, 20, true)], probe, 0);
  m.step([hand(1, 300, 300, true)], probe, 60);
  const off = m.step([hand(1, 300, 300, false)], probe, 120).actions.find((a) => a.type === "up");
  assert.ok(off && off.type === "up" && !off.tap);
});

test("router: letting go happens where the pinch was, not where the opening fingers point", () => {
  // opening the fingers slides the cursor from the pinch back to the fingertip (up and out, here 50 px)
  const opened = (x: number, y: number) => hand(1, x + 20, y - 46, false);
  const pinchStill = (r: HandRouter<El>, probe: (p: Pt) => Target<El>, x: number, y: number) => {
    r.step([hand(1, x, y, false)], probe, 0);
    for (let t = 16; t <= 16 + SETTLE.ms + 32; t += 16) r.step([hand(1, x, y, true)], probe, t);
  };
  // a tap on empty 3D space: a click exactly where it pressed (a pointer click that moves over 2 px is a drag)
  const tap = new HandRouter<El>();
  pinchStill(tap, page(null), 700, 300);
  const up = tap.step([opened(700, 300)], page(null), 300).actions.find((a) => a.type === "up");
  assert.ok(up && up.type === "up" && up.tap && up.p.x === 700 && up.p.y === 300);
  // trembling a little while pinched is still a tap, released where it went down
  const shaky = new HandRouter<El>();
  pinchStill(shaky, page(null), 700, 300);
  shaky.step([hand(1, 706, 297, true)], page(null), 200);
  const up2 = shaky.step([opened(706, 297)], page(null), 220).actions.find((a) => a.type === "up");
  assert.ok(up2 && up2.type === "up" && up2.tap && up2.p.x === 700 && up2.p.y === 300);
  // a drag across the 3D view (an orbit) is not a click, and ends where the pinch last was
  const orbit = new HandRouter<El>();
  pinchStill(orbit, page(null), 700, 300);
  orbit.step([hand(1, 760, 300, true)], page(null), 200);
  orbit.step([hand(1, 820, 310, true)], page(null), 216);
  const up3 = orbit.step([opened(820, 310)], page(null), 232).actions.find((a) => a.type === "up");
  assert.ok(up3 && up3.type === "up" && !up3.tap && up3.p.x === 820 && up3.p.y === 310);
  // a stroke on the pad ends at its last pinched point: no hook as the fingers open
  const pen = new HandRouter<El>();
  pinchStill(pen, page(), 200, 200);
  pen.step([hand(1, 260, 220, true)], page(), 200);
  const up4 = pen.step([opened(260, 220)], page(), 216).actions.find((a) => a.type === "up");
  assert.ok(up4 && up4.type === "up" && up4.p.x === 260 && up4.p.y === 220);
  // a quick pinch on a small button still presses it when the opening fingers slide off it
  const btn = new HandRouter<El>();
  btn.step([hand(1, 60, 40, false)], page(), 0);
  btn.step([hand(1, 60, 40, true)], page(), 16);
  const up5 = btn.step([hand(1, 80, -6, false)], page(), 120).actions.find((a) => a.type === "up");
  assert.ok(up5 && up5.type === "up" && up5.tap && up5.target.el === UNDO);
});

test("router: holding still over the drawing pad or empty 3D space presses nothing; over a part it selects", () => {
  const empty = new HandRouter<El>();
  for (let t = 0; t <= 2000; t += 16) {
    assert.ok(!empty.step([hand(1, 200, 200, false)], page(), t).actions.some((a) => a.type === "press"));
    assert.ok(!empty.step([hand(1, 700, 300, false)], page(null), t).actions.some((a) => a.type === "press"));
  }
  const part = new HandRouter<El>();
  let n = 0;
  for (let t = 0; t <= 1000; t += 16) n += part.step([hand(1, 700, 300, false)], page("mug:handle"), t).actions.filter((a) => a.type === "press").length;
  assert.equal(n, 1);
});

test("router: a slider is dragged by a pinch; a hand that disappears lets go of what it held", () => {
  const r = new HandRouter<El>();
  const probe = page();
  r.step([hand(1, 1000, 750, false)], probe, 0);
  r.step([hand(1, 1000, 750, true)], probe, 16);
  // squeezing slides the pinch point a little: the slider does not move while the pinch settles
  assert.deepEqual(types(r.step([hand(1, 1006, 752, true)], probe, 60).actions), []);
  // a pinch still sliding as it squeezes waits for the first still frame
  const slow = new HandRouter<El>();
  slow.step([hand(1, 1000, 750, false)], probe, 0);
  slow.step([hand(1, 1000, 750, true)], probe, 16);
  let x = 1000;
  for (let t = 32; t <= 112; t += 16) assert.deepEqual(types(slow.step([hand(1, (x += 5), 750, true)], probe, t).actions), [], `t ${t}`);
  const settled = slow.step([hand(1, x, 750, true)], probe, 128).actions;
  assert.ok(settled.length === 1 && settled[0]!.type === "down" && settled[0]!.p.x === x);
  // still for a frame after the settle time: it presses
  const d = r.step([hand(1, 1006, 752, true)], probe, 16 + SETTLE.ms).actions;
  assert.ok(d[0]!.type === "down" && d[0]!.target.el === SLIDER && d[0]!.p.x === 1006);
  assert.deepEqual(types(r.step([hand(1, 1040, 760, true)], probe, 33).actions), ["move"]);
  const gone = r.step([], probe, 50).actions;
  assert.ok(gone.length === 1 && gone[0]!.type === "up" && !gone[0]!.tap);
  assert.equal(NONE.kind, "none");
});

test("router: a pinch held still on the pad is a hold (it finishes a polygon)", () => {
  const r = new HandRouter<El>();
  const probe = page();
  r.step([hand(1, 200, 200, false)], probe, 0);
  let holds = 0;
  for (let t = 16; t <= 1200; t += 16) holds += r.step([hand(1, 200, 200, true)], probe, t).actions.filter((a) => a.type === "hold").length;
  assert.equal(holds, 1);
});

// ---------------------------------------------------------------------------- the whole path

test("synthetic hands through registry, filter, mapping, 3D pinch and router draw one straight stroke, no hooks", () => {
  const reg = new HandRegistry();
  const pinches = new PinchReader();
  const pens = new PinchCursor();
  const router = new HandRouter<El>();
  const r = noise(11);
  const sw = 1000,
    sh = 700;
  const probe = (p: Pt): Target<El> => (p.x < 900 ? { kind: "surface", el: PAD } : { kind: "press", el: UNDO });
  const all: Action<El>[] = [];
  const stroke: Pt[] = [];
  let camT = 0;
  // 2.6 s, camera at 30 fps, page at 60: point for 0.6 s; the fingers close over 0.15 s with the palm
  // still (as a real pinch does); draw a line to the right for 1.05 s; open over 0.15 s; point again
  const open = poseHand("open"),
    shut = poseHand("pinch");
  for (let t = 0; t <= 2600; t += 16) {
    const closing = Math.min(1, Math.max(0, (t - 600) / 150)) - Math.min(1, Math.max(0, (t - 1800) / 150));
    const travel = Math.min(1, Math.max(0, (t - 750) / 1050));
    const at = { x: 200 + travel * 400, y: 350 };
    if (t >= camT) {
      const c = screenToCam(at, CAM_H, sw, sh);
      const anchor = lm(seen(open, 0.9).image, TIP);
      const v = seen(open.map((p, i) => ({ x: p.x + (shut[i]!.x - p.x) * closing, y: p.y + (shut[i]!.y - p.y) * closing, z: p.z + (shut[i]!.z - p.z) * closing })), 0.9);
      reg.update([jitter(v.image.map((p) => ({ x: p.x - anchor.x + c.x, y: p.y - anchor.y + c.y })), r, 1.5)], t, [v.world]);
      camT += 33;
    }
    const hands = reg.view(t).map((h) => ({ id: h.id, lm: h.lm.map((p) => camToScreen(p, CAM_H, sw, sh)), world: h.world }));
    const read = pinches.update(hands, t);
    const ins = hands.map((h) => {
      const p = read.get(h.id)!;
      return { id: h.id, tip: lm(h.lm, TIP), cursor: pens.update(h.id, h.lm, p.closed, p.gap), closed: p.closed, scale: handScale(h.lm) };
    });
    const { actions } = router.step(ins, probe, t);
    for (const a of actions) if (a.type === "down" || a.type === "move") stroke.push(a.p);
    all.push(...actions);
  }
  assert.equal(all.filter((a) => a.type === "down").length, 1, "one pen down: no flicker");
  assert.equal(all.filter((a) => a.type === "up").length, 1, "one pen up");
  assert.ok(stroke.length > 40, `${stroke.length} points`);
  const xs = stroke.map((p) => p.x);
  assert.ok(Math.max(...xs) - Math.min(...xs) > 360, `the line covers the travel (${Math.max(...xs) - Math.min(...xs)})`);
  // straight from end to end: no hook where the fingers closed, none where they opened
  const y0 = stroke[0]!.y;
  const worst = Math.max(...stroke.map((p) => Math.abs(p.y - y0)));
  assert.ok(worst < 6, `worst ${worst.toFixed(1)} px off the line`);
});

// ---------------------------------------------------------------------------- camera errors (getUserMedia stubbed)

test("camera: a denied or missing camera gives a clear message, and nothing else is loaded", async () => {
  assert.equal(cameraError(new DOMException("no", "NotAllowedError")).state, "denied");
  assert.equal(cameraError(new DOMException("no", "NotFoundError")).state, "unavailable");
  assert.equal(cameraError(new DOMException("busy", "NotReadableError")).state, "unavailable");
  assert.equal(cameraError(new Error("?")).state, "error");
  const real = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const asked: MediaStreamConstraints[] = [];
  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async (c: MediaStreamConstraints) => {
            asked.push(c);
            throw new DOMException("denied", "NotAllowedError");
          },
        },
      },
    });
    const res = await new CameraHands(() => {}).start();
    assert.equal(res.state, "denied");
    assert.match(res.message, /permission/);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.audio, false, "no microphone is ever asked for");
    assert.equal((asked[0]!.video as MediaTrackConstraints).facingMode, "user");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    assert.equal((await new CameraHands(() => {}).start()).state, "unavailable");
  } finally {
    if (real) Object.defineProperty(globalThis, "navigator", real);
  }
});

// ---------------------------------------------------------------------------- privacy

test("the page may only talk to its own origin, and may run hand tracking's WebAssembly", async () => {
  const { contentSecurityPolicy } = await import("../server/csp.ts");
  const csp: Record<string, string[]> = Object.fromEntries(contentSecurityPolicy().split("; ").map((d) => [d.split(" ")[0]!, d.split(" ").slice(1)]));
  assert.deepEqual(csp["connect-src"], ["'self'", "blob:", "data:"]);
  assert.ok(csp["script-src"]!.includes("'wasm-unsafe-eval'"));
  assert.ok(!csp["script-src"]!.includes("'unsafe-eval'") && !csp["script-src"]!.includes("'unsafe-inline'"));
  assert.deepEqual(csp["worker-src"], ["'self'", "blob:"]);
  for (const list of Object.values(csp)) assert.ok(!list.some((s) => /^https?:/.test(s)), "no outside hosts");
  // the dev server's version adds only Vite's inline preamble, its hot-reload websocket and OpenUI's devtools script
  const dev: Record<string, string[]> = Object.fromEntries(contentSecurityPolicy(true).split("; ").map((d) => [d.split(" ")[0]!, d.split(" ").slice(1)]));
  assert.deepEqual(dev["connect-src"], ["'self'", "blob:", "data:", "ws:", "wss:"]);
  assert.ok(dev["script-src"]!.includes("'unsafe-inline'") && !dev["script-src"]!.includes("'unsafe-eval'"));
  assert.deepEqual(dev["script-src"]!.filter((s) => s.startsWith("https:")), ["https://cdn.jsdelivr.net"]);
});

// ---------------------------------------------------------------------------- hands at an angle (3D)

/** A synthetic hand in `pose`, turned, as the camera (picture) and the tracker (3D) see it. */
const view = (pose: Pose, yaw = 0, pitch = 0) => {
  const v = seen(turnHand(poseHand(pose), yaw, pitch));
  return { lm: v.image, world: v.world };
};
/** Holds a hand still for `ms` and returns the reading at the end. */
const holdFor = (r: PinchReader, h: { lm: Landmarks; world?: ReturnType<typeof view>["world"] | null }, from: number, ms: number) => {
  let out = r.update([{ id: 1, ...h }], from).get(1)!;
  for (let t = from + 16; t <= from + ms; t += 16) out = r.update([{ id: 1, ...h }], t).get(1)!;
  return out;
};
const ANGLES: [number, number][] = [];
for (let yaw = -90; yaw <= 90; yaw += 10) for (let pitch = -60; pitch <= 80; pitch += 10) ANGLES.push([yaw, pitch]);

test("a relaxed hand turned to the camera often looks like a pinch in the picture, never in 3D", () => {
  let fooled2d = 0;
  for (const [yaw, pitch] of ANGLES) {
    const h = view("relaxed", yaw, pitch);
    if (pinchGap(h.lm) < PINCH.close) fooled2d++;
    // read the way the app reads it: in 3D, held for a while
    assert.equal(holdFor(new PinchReader(), h, 0, 300).closed, false, `relaxed hand read as a pinch at yaw ${yaw}, pitch ${pitch}`);
    assert.ok(Math.abs(pinchGap3(h.world) - pinchGap3(view("relaxed").world)) < 1e-9, "the 3D gap does not change with the angle");
  }
  // the reason for 3D: the picture alone is fooled at many of these angles (38 of 285 when measured)
  assert.ok(fooled2d >= 20, `2D was fooled at ${fooled2d} angles`);
});

test("a real pinch reads as a pinch at every angle; a fist never does, with the thumb right by the index tip", () => {
  for (const [yaw, pitch] of ANGLES) {
    assert.equal(holdFor(new PinchReader(), view("pinch", yaw, pitch), 0, 300).closed, true, `pinch missed at yaw ${yaw}, pitch ${pitch}`);
    const fist = view("fist", yaw, pitch);
    assert.ok(pinchGap3(fist.world) < PINCH.close, "the fist's thumb is as close to the index tip as a pinch's");
    const r = holdFor(new PinchReader(), fist, 0, 300);
    assert.equal(r.closed, false, `fist read as a pinch at yaw ${yaw}, pitch ${pitch}`);
    assert.equal(r.fist, true);
  }
  assert.ok(indexReach3(view("pinch").world) > PINCH.minReach && indexReach3(view("fist").world) < PINCH.minReach);
  assert.ok(Math.abs(handScale3(view("open", 40, 30).world) - 0.085) < 0.002, "3D hand length is about 8.5 cm at any angle");
});

test("a glimpse of a pinch presses nothing, and a flicker open never lifts the pen", () => {
  const r = new PinchReader();
  const open = view("open"),
    shut = view("pinch");
  holdFor(r, open, 0, 200);
  // closed for one camera frame (33 ms): never reported
  assert.equal(holdFor(r, shut, 216, 33).closed, false);
  assert.equal(holdFor(r, open, 265, 100).closed, false);
  // closed for longer than PINCH.closeMs: a pinch
  assert.equal(holdFor(r, shut, 400, PINCH.closeMs + 20).closed, true);
  // a dropout of one frame (the fingers read open for 33 ms) keeps it closed...
  assert.equal(holdFor(r, open, 500, 33).closed, true);
  assert.equal(holdFor(r, shut, 549, 50).closed, true);
  // ...while letting go for longer than PINCH.openMs opens it
  assert.equal(holdFor(r, open, 620, PINCH.openMs + 20).closed, false);
});

// ---------------------------------------------------------------------------- finger signs

test("fingers up are counted the same at any angle: a fist 0, pointing 1, two, three, an open hand 4", () => {
  const want: [Pose, number][] = [["fist", 0], ["point", 1], ["two", 2], ["three", 3], ["open", 4]];
  for (const [pose, n] of want)
    for (const [yaw, pitch] of [[0, 0], [50, 0], [-60, 30], [30, -40], [70, 50]] as const) {
      const h = view(pose, yaw, pitch);
      assert.equal(fingersUp(h.lm, h.world), n, `${pose} at yaw ${yaw}, pitch ${pitch}`);
    }
});

test("a sign folds the thumb in; a hand aiming to pinch holds it out and is never a sign", () => {
  for (const [yaw, pitch] of [[0, 0], [50, 0], [-60, 30], [30, -40], [70, 50]] as const) {
    for (const pose of ["point", "two", "three", "fist"] as const) {
      const h = view(pose, yaw, pitch);
      assert.ok(thumbTucked(h.lm, h.world), `${pose} at yaw ${yaw}, pitch ${pitch}: thumb should read as folded in`);
    }
    for (const pose of ["open", "relaxed", "pinch"] as const) {
      const h = view(pose, yaw, pitch);
      assert.ok(!thumbTucked(h.lm, h.world), `${pose} at yaw ${yaw}, pitch ${pitch}: thumb should read as out`);
    }
  }
});

test("a sign acts once it has been held, only when it would change something, and not the pose a press was made with", () => {
  const r = new SignReader();
  let tool = 1; // the pen
  const wanted = (n: number) => n !== tool && [1, 2, 3].includes(n);
  const show = (count: number, t: number, ready = true, holdMs: number = SIGN.holdMs, blocked = false) => r.update([{ id: 1, count, blocked, ready, holdMs }], t, wanted);
  // showing the tool already picked does nothing
  for (let t = 0; t <= 1500; t += 50) assert.equal(show(1, t).fired, null);
  // two fingers: nothing for a glimpse; held, the chip fills (timed from when they went up), then the eraser, once
  assert.equal(show(2, 1600).shown.length, 0);
  assert.ok(Math.abs(show(2, 1600 + SIGN.holdMs / 2).shown[0]!.k - 0.5) < 1e-9);
  const fired = show(2, 1600 + SIGN.holdMs).fired;
  assert.deepEqual(fired, { id: 1, count: 2 });
  tool = 2;
  assert.equal(show(2, 3000).fired, null);
  // pinching (or pressing) starts the count over: it runs again from when the hand is free
  show(1, 3100);
  show(1, 3100 + SIGN.holdMs - 100, true, SIGN.holdMs, true);
  assert.equal(show(1, 3100 + SIGN.holdMs + 50).fired, null);
  assert.deepEqual(show(1, 3100 + SIGN.holdMs * 2 + 100).fired, { id: 1, count: 1 });
  tool = 1;
  // pressing a button while pointing: that pointing is spent, and does not pick the pen later...
  tool = 3;
  r.spend(1, 1);
  for (let t = 6000; t <= 8000; t += 50) assert.equal(show(1, t).fired, null);
  // ...not even after a one-frame miscount while moving...
  show(2, 8016, false);
  for (let t = 8032; t <= 9000; t += 16) assert.equal(show(1, t).fired, null);
  // ...but opening the hand (while it cannot sign) and pointing again is a new sign
  for (let t = 9016; t <= 9400; t += 16) show(4, t, false);
  let pen = null;
  for (let t = 9416; t <= 9416 + SIGN.holdMs + 300 && !pen; t += 16) pen = show(1, t).fired;
  assert.deepEqual(pen, { id: 1, count: 1 });
  tool = 1;
  // the second hand, while the other draws, signs faster
  assert.deepEqual(r.update([{ id: 2, count: 2, blocked: false, ready: true, holdMs: SIGN.otherHandMs }], 12000, wanted).fired, null);
  assert.deepEqual(r.update([{ id: 2, count: 2, blocked: false, ready: true, holdMs: SIGN.otherHandMs }], 12000 + SIGN.otherHandMs, wanted).fired, { id: 2, count: 2 });
});

test("a sign is not lost to a misread frame: brief lapses keep the hold, a real one (moving away) starts it over", () => {
  const wanted = (n: number) => n === 2;
  // the thumb or the stillness misread on one frame in four, like a real camera on a borderline hand:
  // the hold still completes on time (one restart per lapse made this nearly impossible)
  const r = new SignReader();
  let fired: number | null = null;
  for (let i = 0, t = 0; t <= 3000 && fired === null; i++, t += 33) {
    const res = r.update([{ id: 1, count: 2, blocked: false, ready: i % 4 !== 3, holdMs: SIGN.holdMs }], t, wanted);
    if (res.fired) fired = t;
  }
  assert.ok(fired !== null && fired >= SIGN.holdMs && fired <= SIGN.holdMs + 2 * 33 + SIGN.changeMs, `fired at ${fired}`);
  // random lapses, 15% of frames, never two in a row longer than the grace: same
  let seed = 5;
  const rnd = () => ((seed = (seed * 16807) % 2147483647), seed / 2147483647);
  for (let run = 0; run < 20; run++) {
    const q = new SignReader();
    let at: number | null = null;
    for (let t = 0; t <= 3000 && at === null; t += 33) if (q.update([{ id: 1, count: 2, blocked: false, ready: rnd() > 0.15, holdMs: SIGN.holdMs }], t, wanted).fired) at = t;
    assert.ok(at !== null && at <= SIGN.holdMs + SIGN.graceMs, `run ${run}: fired at ${at}`);
  }
  // moving (not still) for longer than the grace: the hold starts over from when it is still again
  const m = new SignReader();
  for (let t = 0; t <= 400; t += 33) m.update([{ id: 1, count: 2, blocked: false, ready: true, holdMs: SIGN.holdMs }], t, wanted);
  for (let t = 433; t <= 433 + SIGN.graceMs + 100; t += 33) assert.equal(m.update([{ id: 1, count: 2, blocked: false, ready: false, holdMs: SIGN.holdMs }], t, wanted).fired, null);
  const back = 433 + SIGN.graceMs + 133;
  let again: number | null = null;
  for (let t = back; t <= back + 2000 && again === null; t += 33) if (m.update([{ id: 1, count: 2, blocked: false, ready: true, holdMs: SIGN.holdMs }], t, wanted).fired) again = t;
  // (timed from its last moving frame, a frame or two before: had the hold carried on, it would fire at once)
  assert.ok(again !== null && again - back >= SIGN.holdMs - 3 * 33, `restarted: fired ${again! - back} ms after it was still again`);
  // a sign that completes during a lapse waits for the hand to read as a sign again
  const w = new SignReader();
  for (let t = 0; t <= 270; t += 30) assert.equal(w.update([{ id: 1, count: 2, blocked: false, ready: true, holdMs: 300 }], t, wanted).fired, null);
  assert.equal(w.update([{ id: 1, count: 2, blocked: false, ready: false, holdMs: 300 }], 300, wanted).fired, null);
  assert.equal(w.update([{ id: 1, count: 2, blocked: false, ready: false, holdMs: 300 }], 330, wanted).fired, null);
  assert.deepEqual(w.update([{ id: 1, count: 2, blocked: false, ready: true, holdMs: 300 }], 360, wanted).fired, { id: 1, count: 2 });
});

test("a spent pose signs again once the hand has moved well away from where it pressed", () => {
  const r = new SignReader();
  const wanted = (n: number) => n === 1;
  const show = (t: number, x: number) => r.update([{ id: 1, count: 1, mask: 1, blocked: false, ready: true, holdMs: SIGN.holdMs, at: { x, y: 400 }, scale: 100 }], t, wanted).fired;
  // pressed Undo while pointing: pointing there is spent
  r.spend(1, 1, { x: 100, y: 400 });
  for (let t = 0; t <= 2000; t += 33) assert.equal(show(t, 100 + Math.min(t, 100)), null, "still near the button");
  // moved more than SIGN.leaveSpent hand scales away and held still: the pen
  let fired = null;
  const x = 100 + SIGN.leaveSpent * 100 + 40;
  for (let t = 2033; t <= 2033 + SIGN.holdMs + 100 && !fired; t += 33) fired = show(t, x);
  assert.deepEqual(fired, { id: 1, count: 1 });
});

test("out of a pinch: opening into the fingers it pinched with is no sign; showing other fingers is", () => {
  const wanted = (n: number) => n === 1 || n === 2;
  const run = (pinchedWith: number, mask: number, count: number) => {
    const r = new SignReader();
    for (let t = 0; t <= 300; t += 33) {
      r.pinched(1, pinchedWith, t);
      r.update([{ id: 1, count: 0, mask: pinchedWith & ~1, blocked: true, ready: false, holdMs: SIGN.holdMs }], t, wanted);
    }
    // let go: blocked for SIGN.afterPinchMs while the hand unfolds, then free
    let fired = null;
    for (let t = 333; t <= 333 + SIGN.afterPinchMs + SIGN.holdMs + 600 && !fired; t += 33)
      fired = r.update([{ id: 1, count, mask, blocked: t < 333 + SIGN.afterPinchMs, ready: true, holdMs: SIGN.holdMs }], t, wanted).fired;
    return fired;
  };
  // drawn with the other fingers curled (holding a pen): opening straightens the index, a ☝, which is how the hand opened
  assert.equal(run(0b0000, 0b0001, 1), null);
  // ...but two fingers after it is a sign (the middle finger came up on purpose): the eraser right after drawing
  assert.deepEqual(run(0b0000, 0b0011, 2), { id: 1, count: 2 });
  // pinched with the other fingers up (an "OK"): folding them to point is a sign
  assert.deepEqual(run(0b1110, 0b0001, 1), { id: 1, count: 1 });
  assert.deepEqual(run(0b1110, 0b0011, 2), { id: 1, count: 2 });
  // letting go, the hand is already folding into ✌ for the last frames the pinch still reads closed:
  // what it pinched with is the pose it held through the pinch, so the ✌ is still a sign
  const r = new SignReader();
  const wanted2 = (n: number) => n === 2;
  for (let t = 0; t <= 600; t += 33) {
    r.pinched(1, t < 500 ? 0b1110 : 0b0010, t);
    r.update([{ id: 1, count: t < 500 ? 3 : 1, mask: t < 500 ? 0b1110 : 0b0010, blocked: true, ready: false, holdMs: SIGN.holdMs }], t, wanted2);
  }
  let fired = null;
  for (let t = 633; t <= 633 + SIGN.afterPinchMs + SIGN.holdMs + 600 && !fired; t += 33)
    fired = r.update([{ id: 1, count: 2, mask: 0b0011, blocked: t < 633 + SIGN.afterPinchMs, ready: true, holdMs: SIGN.holdMs }], t, wanted2).fired;
  assert.deepEqual(fired, { id: 1, count: 2 });
});

// ---------------------------------------------------------------------------- signs on real-looking hands

/**
 * Hands built from joint angles (synthetic.ts jointedHand), the many ways people show the same count:
 * fingers curled tight or loosely, the thumb across them, against the side of the middle finger,
 * holding the ring finger down or lying along the palm; and hands aiming to pinch, which must not
 * read as signs. Turned up to 55° either way and with tracking noise (about 5 mm a joint).
 */
function signHands(seed: number) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647), s / 2147483647);
  const U = (a: number, b: number) => a + (b - a) * rnd();
  const box = (x: [number, number], y: [number, number], z: [number, number]): Pt3 => ({ x: U(...x), y: U(...y), z: U(...z) });
  const up = (spread = 0): FingerJoints => ({ mcp: U(0, 25), pip: U(0, 20), dip: U(0, 15), spread });
  const curled = (): FingerJoints => (rnd() < 0.5 ? { mcp: U(60, 90), pip: U(85, 110), dip: U(40, 70) } : { mcp: U(30, 60), pip: U(55, 90), dip: U(20, 50) });
  const aim = (): FingerJoints => ({ mcp: U(5, 30), pip: U(10, 40), dip: U(5, 25), spread: U(-6, 0) });
  const tucked = () => box([-62, -44], [52, 72], [-62, -38]);
  const thumbs = {
    across: () => ({ mcp: tucked(), tip: box([-15, 20], [-10, 30], [-75, -45]) }),
    sideOfMiddle: () => ({ mcp: tucked(), tip: box([-35, -18], [-15, 20], [-85, -55]) }),
    holdRing: () => ({ mcp: tucked(), tip: box([5, 35], [-5, 30], [-70, -40]) }),
    alongPalm: () => ({ mcp: tucked(), tip: box([-10, 25], [25, 55], [-40, -20]) }),
    out: () => ({ mcp: box([-98, -86], [55, 67], [-37, -25]), tip: box([-150, -125], [-10, 30], [-50, -20]) }),
    ready: () => ({ mcp: box([-86, -74], [56, 68], [-51, -39]), tip: box([-85, -55], [-55, -15], [-70, -40]) }),
    wide: () => ({ mcp: box([-90, -76], [55, 67], [-48, -34]), tip: box([-110, -72], [-35, 15], [-70, -35]) }),
    alongIndex: () => ({ mcp: box([-81, -69], [56, 68], [-41, -29]), tip: box([-80, -60], [-40, -5], [-45, -20]) }),
  };
  type F4 = [FingerJoints, FingerJoints, FingerJoints, FingerJoints];
  const one = (): F4 => [up(U(-6, 2)), curled(), curled(), curled()];
  const two = (): F4 => [up(U(-14, -2)), up(U(2, 12)), curled(), curled()];
  const three = (): F4 => [up(U(-12, -2)), up(U(-3, 5)), up(U(3, 12)), curled()];
  const families: { name: string; count: number | null; fingers: () => F4; thumb: keyof typeof thumbs }[] = [
    { name: "☝ thumb across the fingers", count: 1, fingers: one, thumb: "across" },
    { name: "☝ thumb on the side of the middle finger", count: 1, fingers: one, thumb: "sideOfMiddle" },
    { name: "☝ thumb along the palm", count: 1, fingers: one, thumb: "alongPalm" },
    { name: "✌ thumb across", count: 2, fingers: two, thumb: "across" },
    { name: "✌ thumb holding the ring finger", count: 2, fingers: two, thumb: "holdRing" },
    { name: "✌ thumb against the middle finger", count: 2, fingers: two, thumb: "sideOfMiddle" },
    { name: "3 thumb holding the little finger", count: 3, fingers: three, thumb: "holdRing" },
    { name: "aiming, holding a pen, thumb ready", count: null, fingers: () => [aim(), curled(), curled(), curled()], thumb: "ready" },
    { name: "aiming, holding a pen, thumb wide", count: null, fingers: () => [aim(), curled(), curled(), curled()], thumb: "wide" },
    { name: "aiming, thumb along the index", count: null, fingers: () => [aim(), curled(), curled(), curled()], thumb: "alongIndex" },
    { name: "aiming with two, thumb ready", count: null, fingers: () => [aim(), up(), curled(), curled()], thumb: "ready" },
    { name: "aiming with two, thumb wide", count: null, fingers: () => [aim(), up(), curled(), curled()], thumb: "wide" },
    { name: "an L: index up, thumb out", count: null, fingers: one, thumb: "out" },
    { name: "two up, thumb out", count: null, fingers: two, thumb: "out" },
  ];
  const noise = (w: World, amp: number): World => w.map((p) => ({ x: p.x + (rnd() - 0.5) * 2 * amp, y: p.y + (rnd() - 0.5) * 2 * amp, z: p.z + (rnd() - 0.5) * 2 * amp }));
  const sample = (f: (typeof families)[number], side: 1 | -1) => {
    const v = seen(noise(turnHand(jointedHand({ fingers: f.fingers(), thumb: thumbs[f.thumb]() }, side), U(-55, 55), U(-45, 45)), 8));
    return { lm: v.image, world: v.world };
  };
  return { families, sample };
}
/** What the controller reads as a sign this frame: the thumb folded in and clear of the index tip (or a fist). */
const readsAsSign = (h: { lm: Landmarks; world: World }) => thumbTucked(h.lm, h.world) && (pinchGap3(h.world) >= SIGN.openGap || indexReach3(h.world) < PINCH.minReach);

test("real-looking ☝ ✌ and 3 read as signs nearly every frame, however the thumb is folded; aiming hands almost never do", () => {
  const { families, sample } = signHands(20261218);
  const N = 300;
  for (const f of families)
    for (const side of [1, -1] as const) {
      let ok = 0;
      for (let i = 0; i < N; i++) {
        const h = sample(f, side);
        const sign = readsAsSign(h);
        if (f.count === null) ok += sign && fingersUp(h.lm, h.world) >= 1 && fingersUp(h.lm, h.world) <= 3 ? 1 : 0;
        else ok += sign && fingersUp(h.lm, h.world) === f.count ? 1 : 0;
      }
      const rate = ok / N;
      if (f.count === null) assert.ok(rate <= 0.02, `${f.name} (${side === 1 ? "right" : "left"} hand): read as a sign on ${(rate * 100).toFixed(1)}% of frames`);
      else assert.ok(rate >= 0.97, `${f.name} (${side === 1 ? "right" : "left"} hand): recognised on only ${(rate * 100).toFixed(1)}% of frames`);
    }
});

test("the thumb reading is the same at any angle and for either hand, and the finger mask names the fingers", () => {
  const h = jointedHand({ fingers: [{ mcp: 5, pip: 5, dip: 5 }, { mcp: 5, pip: 5, dip: 5 }, { mcp: 75, pip: 100, dip: 55 }, { mcp: 75, pip: 100, dip: 55 }], thumb: { mcp: { x: -52, y: 62, z: -50 }, tip: { x: 18, y: 12, z: -55 } } });
  const flat = seen(h);
  const ref = thumbIn(flat.image, flat.world);
  for (const side of [1, -1] as const)
    for (const [yaw, pitch] of [[0, 0], [50, 0], [-60, 30], [30, -40], [70, 50]] as const) {
      const v = seen(turnHand(side === 1 ? h : h.map((p) => ({ ...p, x: -p.x })), yaw, pitch));
      assert.ok(Math.abs(thumbIn(v.image, v.world) - ref) < 1e-9, `yaw ${yaw} pitch ${pitch} side ${side}`);
      assert.equal(fingerMask(v.image, v.world), 0b0011);
    }
});

test("router: a hand showing a sign over the 3D view holds the sign instead of pressing the part under it; buttons still press", () => {
  const probe = page("chair:leg");
  // pointing (no sign here): holding still on a part presses it
  const a = new HandRouter<El>();
  let pressed = false;
  for (let t = 0; t <= DWELL.holdMs + 100; t += 16) pressed ||= a.step([{ ...hand(1, 700, 300, false), signing: false }], probe, t).actions.some((x) => x.type === "press");
  assert.ok(pressed);
  // two fingers up for Move: the same stillness is the sign being held; no ring, no press
  const b = new HandRouter<El>();
  for (let t = 0; t <= DWELL.holdMs + 300; t += 16) {
    const res = b.step([{ ...hand(1, 700, 300, false), signing: true }], probe, t);
    assert.equal(res.cursors[0]!.dwell, 0);
    assert.ok(!res.actions.some((x) => x.type === "press"));
  }
  // over a button, a sign still presses it (the button is what the fingertip is on)
  const c = new HandRouter<El>();
  let undo = false;
  for (let t = 0; t <= DWELL.holdMs + 100; t += 16) undo ||= c.step([{ ...hand(1, 50, 20, false), signing: true }], probe, t).actions.some((x) => x.type === "press" && x.target.el === UNDO);
  assert.ok(undo);
});

// ---------------------------------------------------------------------------- two hands: zoom, turn, tilt

test("two hands: turning them like a wheel turns the view, moving both tilts it, and small wobbles do neither", () => {
  const probe = page();
  const start = (r: HandRouter<El>) => {
    r.step([hand(1, 500, 400, false), hand(2, 700, 400, false)], probe, 0);
    r.step([hand(1, 500, 400, true), hand(2, 700, 400, true)], probe, 16);
  };
  // a wobble below every threshold: nothing moves
  const w = new HandRouter<El>();
  start(w);
  const wobble = w.step([hand(1, 503, 404, true), hand(2, 698, 397, true)], probe, 33).actions.filter((a) => a.type === "nav");
  assert.equal(wobble.length, 0);
  // turning clockwise by 30°, about the middle: a turn, no zoom, no move
  const t = new HandRouter<El>();
  start(t);
  const a = (30 * Math.PI) / 180;
  const turned = t.step([hand(1, 600 - 100 * Math.cos(a), 400 - 100 * Math.sin(a), true), hand(2, 600 + 100 * Math.cos(a), 400 + 100 * Math.sin(a), true)], probe, 33).actions;
  const n = turned.find((x) => x.type === "nav");
  assert.ok(n && n.type === "nav" && Math.abs(n.twist - a) < 1e-9 && n.zoom === 1 && n.dx === 0 && n.dy === 0, JSON.stringify(n));
  // both hands up by 80 px: a tilt (dy), no turn, no zoom
  const m = new HandRouter<El>();
  start(m);
  const moved = m.step([hand(1, 500, 320, true), hand(2, 700, 320, true)], probe, 33).actions.find((x) => x.type === "nav");
  assert.ok(moved && moved.type === "nav" && Math.abs(moved.dy + 80) < 1e-9 && moved.twist === 0 && moved.zoom === 1);
  assert.ok(NAV.move * 120 < 80, "the move threshold is below the test's move");
});

test("the registry and the simulated hands carry each hand's 3D points through", () => {
  const reg = new HandRegistry();
  const h = view("two", 30, 20);
  for (let i = 0; i < 4; i++) reg.update([h.lm.map((p) => ({ x: p.x + 800, y: p.y + 450 }))], i * 33, [h.world]);
  const v = reg.view(4 * 33)[0]!;
  assert.ok(v.world && v.world.length === 21);
  assert.equal(fingersUp(v.lm, v.world), 2);
});
