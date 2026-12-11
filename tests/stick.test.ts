/**
 * Decorations that stick to their parent's surface, soft shapes and named outlines
 * (no network, no Blender: the Blender op itself is checked live, see README).
 * Run: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { OUTLINES, unitOutline } from "../shared/outlines.ts";
import type { ConcretePart, Part } from "../shared/plan.ts";
import { compileRecipes } from "../server/plan/compile.ts";
import { normalizePart, softenShapes } from "../server/plan/normalize.ts";
import { parseRealSpec, realBox, realRecipes } from "../server/plan/real.ts";
import { shouldStick, stickPayload, sticksByName, withStuckChildren } from "../server/plan/stick.ts";

const heart: [number, number][] = [
  [0, -0.15], [0, 0.15], [0.25, 0.55], [0.55, 0.85], [0.75, 0.95], [0.9, 0.85], [0.95, 0.65], [0.9, 0.4], [0.75, 0.15], [0.55, -0.05],
  [0.35, -0.2], [0.15, -0.3], [0, -0.35], [-0.15, -0.3], [-0.35, -0.2], [-0.55, -0.05], [-0.75, 0.15], [-0.9, 0.4], [-0.95, 0.65],
  [-0.9, 0.85], [-0.75, 0.95], [-0.55, 0.85], [-0.25, 0.55],
];
const balloon: ConcretePart = {
  id: "balloon",
  shapes: [{ type: "inflate", plane: "XY", points: heart, depth: 1.2, offset: 0 }],
  smooth: 0,
  material: { color: "#e0453f", finish: "glossy" },
  pivot: [0, 0.3, 0],
  move: [0, 0, 0],
  rotate: [0, 0, 0],
  scale: [1, 1, 1],
  visible: true,
};
const dots = (n: number, r = 0.05): ConcretePart => ({
  ...balloon,
  id: "balloon_confetti",
  shapes: Array.from({ length: n }, (_, i) => ({ type: "ellipsoid", center: [-0.6 + i * 0.13, 0.4, 0.82], radii: [r, r, 0.02] })),
});
const part = (over: Partial<Part>): Part => ({ id: "x", name: "x", shapes: [], color: "#fff", finish: "matte", on: "balloon", ...over });

test("decorations stick by name; things that hang off or stand out never do", () => {
  for (const name of ["Confetti", "confetti dots", "Polka dots", "Eyes", "Sprinkles", "Glossy highlight", "Logo", "Buttons"])
    assert.ok(sticksByName(part({ name })), name);
  for (const name of ["Balloon neck", "String", "Knot", "Handle", "Front leg", "Candles", "Ears"]) assert.ok(!sticksByName(part({ name })), name);
  // the part's own name decides: "eye patch" sticks, the "neck" of a confetti balloon does not
  assert.ok(sticksByName(part({ name: "Eye patch" })));
  assert.ok(!sticksByName(part({ name: "Balloon neck", role: "neck with confetti print" })));
  // explicit choices win; nothing sticks without a parent
  assert.ok(sticksByName(part({ name: "Rope", stick: "surface" })));
  assert.ok(!sticksByName(part({ name: "Confetti", stick: "none" })));
  assert.ok(!sticksByName(part({ name: "Confetti", on: undefined })));
});

test("small pieces near the parent stick; big or far-away pieces keep the model's placement", () => {
  const confetti = part({ id: "balloon_confetti", name: "Confetti" });
  assert.ok(shouldStick(confetti, dots(10), balloon));
  // one piece as big as the balloon: not a decoration
  assert.ok(!shouldStick(confetti, { ...dots(1), shapes: [{ type: "ellipsoid", center: [0, 0.3, 0.8], radii: [0.9, 0.9, 0.1] }] }, balloon));
  // far away from the balloon
  assert.ok(!shouldStick(confetti, { ...dots(1), shapes: [{ type: "ellipsoid", center: [5, 5, 0.8], radii: [0.05, 0.05, 0.02] }] }, balloon));
  // a drawn-stroke shape is placed by the compiler, not stuck (unless the model asked)
  const drawn = { ...dots(1), shapes: [{ type: "inflate", plane: "XY", points: [[0, 0], [0.1, 0], [0, 0.1]], depth: 0.02 }] };
  assert.ok(!shouldStick(confetti, drawn, balloon));
  assert.ok(shouldStick({ ...confetti, stick: "surface" }, drawn, balloon));
  // the worker gets numbers only: the parent's resolved shapes and transform
  const payload = stickPayload(balloon);
  assert.deepEqual(Object.keys(payload).sort(), ["array", "mirror", "move", "pivot", "rotate", "scale", "shapes"]);
  assert.equal(JSON.stringify(payload).includes("Confetti"), false);
});

test("a parent's stuck children are rebuilt with it", () => {
  const parts = [
    part({ id: "balloon", name: "Balloon", on: undefined }),
    part({ id: "string", name: "String" }),
    part({ id: "confetti", name: "Confetti" }),
    part({ id: "shine", name: "Highlight" }),
    part({ id: "dot_on_shine", name: "Dots", on: "shine" }),
  ];
  assert.deepEqual(withStuckChildren(parts, ["balloon"]), ["balloon", "confetti", "shine", "dot_on_shine"]);
  assert.deepEqual(withStuckChildren(parts, ["string"]), ["string"]);
});

test("a deep extrude of a soft thing becomes an inflated outline; thin and hard things stay", () => {
  const deep = { type: "extrude" as const, plane: "XY" as const, points: heart, depth: 1.6, offset: 0 };
  assert.equal(softenShapes([deep], "Heart balloon")[0]!.type, "inflate");
  assert.equal(softenShapes([deep], "Balloon", "a balloon")[0]!.type, "inflate");
  assert.equal(softenShapes([{ ...deep, depth: 0.05 }], "Heart cookie")[0]!.type, "extrude", "a thin cookie stays a slab");
  assert.equal(softenShapes([deep], "Gear")[0]!.type, "extrude", "hard things keep their flat sides");
  // through the compiler, as a remix would write it
  const { recipes } = compileRecipes({ title: "Balloon", view: "front", parts: [{ id: "balloon", name: "Heart balloon", make: "custom", strokes: [], shapes: [deep] }] }, []);
  assert.equal(recipes[0]!.shapes![0]!.type, "inflate");
});

test("named outlines are exact, closed, bounded and placed in the shape's plane", () => {
  for (const name of OUTLINES) {
    const pts = unitOutline(name);
    assert.ok(pts.length >= 3, name);
    for (const [x, y] of pts) assert.ok(Math.abs(x) <= 1 + 1e-9 && Math.abs(y) <= 1 + 1e-9, name);
    let area = 0;
    for (let i = 0; i < pts.length; i++) area += pts[i]![0] * pts[(i + 1) % pts.length]![1] - pts[(i + 1) % pts.length]![0] * pts[i]![1];
    assert.ok(area > 0, `${name} runs counter-clockwise`);
  }
  // a heart is symmetric left/right
  const h = unitOutline("heart");
  const xs = h.map((p) => p[0]);
  assert.ok(Math.abs(Math.max(...xs) + Math.min(...xs)) < 1e-6);
  const p = normalizePart({ id: "b", name: "Balloon", shapes: [{ type: "inflate", outline: "heart", center: [0.1, 0.3, 0.2], size: [1.2, 1], depth: 0.7 }] }, 0, () => {})!;
  const s = p.shapes[0] as { type: string; points: [number, number][]; offset: number; depth: number };
  assert.equal(s.type, "inflate");
  assert.equal(s.offset, 0.2);
  const [px, py] = [s.points.map((q) => q[0]), s.points.map((q) => q[1])];
  assert.ok(Math.abs(Math.min(...px) - -0.5) < 1e-3 && Math.abs(Math.max(...px) - 0.7) < 1e-3);
  assert.ok(Math.abs(Math.min(...py) - -0.2) < 1e-3 && Math.abs(Math.max(...py) - 0.8) < 1e-3);
  // XZ plane: points are (x, z) at height y
  const flat = normalizePart({ id: "c", name: "Cookie", shapes: [{ type: "extrude", plane: "XZ", outline: "star", center: [0, -0.4, 0.1], size: [0.5, 0.5], depth: 0.04 }] }, 0, () => {})!;
  const f = flat.shapes[0] as { points: [number, number][]; offset: number };
  assert.equal(f.offset, -0.4);
  assert.equal(f.points.length, 10, "a five-pointed star has ten corners");
  // unknown outline names fall back to the normal rules (here: no points -> dropped)
  assert.equal(normalizePart({ id: "d", name: "D", shapes: [{ type: "inflate", outline: "dragon", center: [0, 0, 0] }] }, 0, () => {}), null);
});

test("Real shape can build a heart balloon as a puffy heart", () => {
  const spec = parseRealSpec(
    { size: [40, 40, 30], components: [{ name: "Balloon", shape: "heart", at: [0.5, 0.6, 0.5], size: [1, 0.8, 0.9], color: "#e0453f" }] },
    new Set(),
  )!;
  const [rc] = realRecipes(spec, realBox(spec, { current: { x0: -1, x1: 1, y0: -1, y1: 1, z0: -0.5, z1: 0.5 }, others: [] }), { id: "b", name: "Balloon", strokes: [] }, new Set());
  assert.equal(rc!.shapes![0]!.type, "inflate");
});
