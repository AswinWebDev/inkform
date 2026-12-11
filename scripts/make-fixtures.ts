/**
 * Generates hand-drawn-looking stroke fixtures (canvas pixels, y down) for
 * regression tests and onboarding samples, and renders them to PNG.
 * Usage: npx tsx scripts/make-fixtures.ts
 */
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../server/env.ts";
import { normalizeStrokes } from "../shared/geometry.ts";
import { renderSketch } from "../server/sketch/raster.ts";

type P = [number, number];

let seed = 7;
const rand = () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};

/** Catmull-Rom through control points, with a slow hand wobble. */
function stroke(ctrl: P[], closed = false, wobble = 2.2, samples = 10): P[] {
  const out: P[] = [];
  const n = ctrl.length;
  const segs = closed ? n : n - 1;
  const phase = rand() * 10;
  for (let i = 0; i < segs; i++) {
    const p0 = ctrl[closed ? (i - 1 + n) % n : Math.max(i - 1, 0)]!;
    const p1 = ctrl[i % n]!;
    const p2 = ctrl[(i + 1) % n]!;
    const p3 = ctrl[closed ? (i + 2) % n : Math.min(i + 2, n - 1)]!;
    for (let s = 0; s < samples; s++) {
      const t = s / samples;
      const t2 = t * t,
        t3 = t2 * t;
      const f = (a: number, b: number, c: number, d: number) =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      const k = out.length;
      out.push([
        f(p0[0], p1[0], p2[0], p3[0]) + Math.sin(k * 0.35 + phase) * wobble + (rand() - 0.5) * 0.8,
        f(p0[1], p1[1], p2[1], p3[1]) + Math.cos(k * 0.29 + phase) * wobble + (rand() - 0.5) * 0.8,
      ]);
    }
  }
  if (closed) {
    // overshoot the start a little, like a real pen closing a loop
    const a = out[0]!,
      b = out[1]!,
      c = out[2]!;
    out.push([a[0] + 1, a[1] + 1], [b[0] + 2, b[1]], [c[0] + 2, c[1] - 1]);
  } else {
    out.push(ctrl[n - 1]!);
  }
  return out;
}

const circle = (cx: number, cy: number, rx: number, ry = rx, n = 10): P[] =>
  Array.from({ length: n }, (_, i) => [cx + rx * Math.cos((2 * Math.PI * i) / n), cy + ry * Math.sin((2 * Math.PI * i) / n)] as P);
const loop = (pts: P[], wobble = 1.6) => stroke(pts, true, wobble, 7);
/** A polygon drawn with straight-ish sides: extra control points along each edge keep the spline from rounding it off. */
const poly = (pts: P[], wobble = 1.6, perEdge = 3) =>
  loop(
    pts.flatMap((a, i) => {
      const b = pts[(i + 1) % pts.length]!;
      return Array.from({ length: perEdge }, (_, k) => [a[0] + ((b[0] - a[0]) * k) / perEdge, a[1] + ((b[1] - a[1]) * k) / perEdge] as P);
    }),
    wobble,
  );
const line = (pts: P[], wobble = 1.4) => stroke(pts, false, wobble, 8);

const fixtures: Record<string, P[][]> = {
  // Side view: extra-long nose to the right, stubby wing, two tail fins, cockpit.
  plane: [
    stroke(
      [
        [140, 330],
        [230, 300],
        [420, 290],
        [620, 292],
        [760, 305],
        [880, 330],
        [935, 352],
        [880, 370],
        [760, 385],
        [560, 392],
        [380, 390],
        [230, 375],
        [150, 355],
      ],
      true,
    ),
    stroke(
      [
        [455, 372],
        [585, 368],
        [520, 462],
        [440, 466],
      ],
      true,
      1.4,
      7,
    ),
    stroke([
      [175, 318],
      [130, 190],
      [185, 190],
      [265, 300],
    ]),
    stroke([
      [225, 306],
      [200, 205],
      [245, 205],
      [310, 296],
    ]),
    stroke([
      [640, 293],
      [670, 262],
      [730, 260],
      [770, 300],
    ]),
  ],
  // Side view: round body, lid with knob, curved spout right, loop handle left.
  teapot: [
    stroke(
      [
        [380, 300],
        [470, 285],
        [560, 290],
        [640, 330],
        [680, 420],
        [650, 510],
        [560, 555],
        [440, 555],
        [350, 510],
        [320, 420],
        [340, 340],
      ],
      true,
    ),
    stroke([
      [395, 298],
      [430, 245],
      [500, 228],
      [570, 245],
      [612, 300],
    ]),
    stroke(
      [
        [500, 228],
        [482, 212],
        [500, 194],
        [518, 212],
      ],
      true,
      0.8,
      6,
    ),
    stroke([
      [660, 380],
      [730, 360],
      [770, 300],
      [800, 262],
    ]),
    stroke([
      [672, 455],
      [745, 420],
      [790, 345],
      [818, 280],
    ]),
    stroke([
      [345, 350],
      [270, 330],
      [228, 400],
      [252, 480],
      [335, 500],
    ]),
  ],
  // Front view: table lamp with a cone shade, thin stem and round base.
  lamp: [
    stroke(
      [
        [420, 160],
        [580, 160],
        [660, 330],
        [340, 330],
      ],
      true,
      1.6,
    ),
    stroke([
      [495, 330],
      [492, 470],
      [497, 600],
    ]),
    stroke([
      [512, 330],
      [508, 470],
      [513, 600],
    ]),
    stroke(
      [
        [380, 600],
        [500, 585],
        [620, 600],
        [600, 640],
        [400, 640],
      ],
      true,
      1.4,
    ),
  ],
  // Side view, drawn the common way: wing as a swept shape across the body, round windows.
  plane2: [
    loop([[120, 350], [260, 318], [600, 312], [800, 322], [905, 350], [800, 378], [600, 386], [260, 382]]),
    loop([[470, 340], [560, 340], [450, 470], [395, 470]], 1.2),
    loop([[150, 340], [140, 220], [200, 222], [255, 330]], 1.2),
    loop([[185, 352], [120, 395], [170, 400], [250, 362]], 1.0),
    loop(circle(640, 340, 14, 14, 8), 0.5),
    loop(circle(690, 340, 14, 14, 8), 0.5),
    loop(circle(740, 342, 14, 14, 8), 0.5),
  ],
  // Side view: car body, two wheels, window.
  car: [
    loop([[150, 420], [160, 360], [300, 340], [380, 260], [600, 255], [690, 340], [850, 360], [860, 420]], 1.8),
    loop(circle(290, 430, 58), 1.2),
    loop(circle(720, 430, 58), 1.2),
    loop([[400, 340], [430, 280], [580, 278], [640, 340]], 1.2),
  ],
  // Front view: chair with tall back, seat and four legs (two visible).
  chair: [
    loop([[380, 120], [620, 120], [620, 380], [380, 380]], 1.4),
    loop([[350, 380], [650, 380], [650, 430], [350, 430]], 1.2),
    line([[372, 430], [368, 640]]),
    line([[628, 430], [632, 640]]),
  ],
  // Side view: fish with tail, dorsal fin and an eye.
  fish: [
    loop([[250, 350], [380, 250], [560, 240], [700, 330], [560, 440], [380, 440]], 1.8),
    loop([[700, 330], [830, 240], [800, 340], [840, 450]], 1.4),
    loop([[430, 255], [500, 170], [560, 245]], 1.2),
    loop(circle(330, 320, 16, 16, 8), 0.6),
  ],
  // Front view: flower with stem, five petals and two leaves.
  flower: [
    line([[500, 330], [495, 470], [505, 640]]),
    loop(circle(500, 230, 30, 30, 8), 0.8),
    loop([[500, 200], [470, 120], [500, 90], [530, 120]], 1),
    loop([[530, 220], [610, 180], [635, 215], [610, 250]], 1),
    loop([[520, 255], [575, 330], [545, 355], [505, 290]], 1),
    loop([[480, 255], [455, 355], [425, 330], [480, 260]], 1),
    loop([[470, 220], [390, 250], [365, 215], [390, 180]], 1),
    loop([[498, 520], [580, 470], [620, 490], [560, 530]], 1),
    loop([[500, 560], [420, 520], [380, 540], [440, 575]], 1),
  ],
  // Front view: rocket with nose cone, three fins and a round window.
  rocket: [
    loop([[440, 250], [560, 250], [560, 560], [440, 560]], 1.4),
    loop([[440, 250], [500, 110], [560, 250]], 1.2),
    loop([[440, 460], [360, 600], [440, 560]], 1),
    loop([[560, 460], [640, 600], [560, 560]], 1),
    line([[500, 470], [500, 610]]),
    loop(circle(500, 340, 34, 34, 10), 0.8),
  ],
  // Side view: mug with a D handle.
  mug: [
    loop([[380, 230], [600, 230], [590, 560], [390, 560]], 1.4),
    line([[600, 300], [700, 300], [710, 470], [595, 480]]),
  ],
  // Front view: little house with pointed roof, door and window.
  house: [
    loop([[320, 330], [680, 330], [680, 600], [320, 600]], 1.4),
    loop([[290, 335], [500, 140], [710, 335]], 1.4),
    loop([[460, 600], [460, 480], [540, 480], [540, 600]], 1),
    loop([[360, 380], [430, 380], [430, 440], [360, 440]], 1),
  ],
  // Front view: snowman with three balls, a top hat and a carrot nose.
  snowman: [
    loop(circle(500, 520, 120, 112, 14), 1.4),
    loop(circle(500, 340, 82, 78, 12), 1.2),
    loop(circle(500, 210, 58, 56, 12), 1),
    loop([[440, 160], [560, 160], [545, 70], [455, 70]], 1),
    loop([[500, 212], [585, 225], [500, 228]], 0.6),
  ],
  // Front view: table drawn the quick way, four wobbly legs in a row (back legs a bit shorter).
  table: [
    poly([[230, 300], [770, 300], [770, 345], [230, 345]], 1.8, 4),
    line([[262, 345], [258, 470], [266, 602]], 2.2),
    line([[392, 345], [397, 455], [391, 566]], 2.2),
    line([[606, 345], [601, 455], [608, 572]], 2.2),
    line([[738, 345], [743, 470], [735, 598]], 2.2),
  ],
  // Front view: tree with a two-line trunk and a bumpy cloud crown.
  tree: [
    loop(
      Array.from({ length: 14 }, (_, i) => {
        const a = (2 * Math.PI * i) / 14;
        const r = i % 2 ? 150 : 185;
        return [500 + r * Math.cos(a) * 1.15, 255 + r * Math.sin(a)] as P;
      }),
      2.0,
    ),
    line([[476, 640], [483, 530], [478, 420]], 1.8),
    line([[526, 640], [519, 530], [523, 420]], 1.8),
  ],
  // Side view: chair with a tall back, thin seat and one front and one back leg.
  chair2: [
    poly([[380, 380], [640, 380], [640, 410], [380, 410]], 1.6),
    poly([[380, 150], [412, 150], [412, 380], [380, 380]], 1.6),
    line([[394, 410], [389, 520], [393, 622]], 2.0),
    line([[624, 410], [629, 515], [626, 616]], 2.0),
  ],
  // Side view: boxy car, wobbly body, two wheels and two windows.
  car2: [
    poly([[150, 450], [150, 330], [260, 320], [330, 230], [650, 230], [720, 320], [850, 340], [855, 450]], 2.2, 2),
    loop(circle(300, 455, 62, 62, 12), 1.8),
    loop(circle(700, 455, 62, 62, 12), 1.8),
    poly([[350, 320], [380, 252], [498, 252], [498, 320]], 1.4),
    poly([[530, 320], [530, 252], [630, 252], [690, 320]], 1.4),
  ],
  // Front view: a computer monitor on a stand with a keyboard drawn below it and a row of keys.
  computer: [
    poly([[330, 80], [670, 80], [670, 360], [330, 360]], 1.6),
    poly([[365, 110], [635, 110], [635, 330], [365, 330]], 1.2),
    poly([[475, 360], [525, 360], [560, 425], [440, 425]], 1.2),
    poly([[230, 470], [770, 470], [770, 530], [230, 530]], 1.6),
    ...Array.from({ length: 10 }, (_, i) => poly([[272 + i * 47, 484], [302 + i * 47, 484], [302 + i * 47, 514], [272 + i * 47, 514]], 0.6, 2)),
  ],
};

const outDir = path.join(ROOT, "fixtures", "sketches");
fs.mkdirSync(outDir, { recursive: true });
for (const [name, strokes] of Object.entries(fixtures)) {
  const raw = strokes.map((pts, i) => ({ id: `s${i + 1}`, points: pts.map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]) }));
  fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify({ name, width: 1000, height: 700, strokes: raw }));
  const { strokes: norm } = normalizeStrokes(raw);
  fs.writeFileSync(path.join(outDir, `${name}.png`), renderSketch(norm, { size: 640 }));
  fs.writeFileSync(path.join(outDir, `${name}.grid.png`), renderSketch(norm, { size: 768, annotate: true }));
  console.log(name, raw.length, "strokes", raw.reduce((n, s) => n + s.points.length, 0), "points");
}
