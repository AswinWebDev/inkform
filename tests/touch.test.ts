/**
 * Invented pieces left hanging in the air move until they meet their parent
 * (server/plan/touch.ts). No network, no Blender.
 * Run: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Part, Plan, Shape, Stroke } from "../shared/plan.ts";
import type { Recipe } from "../shared/recipe.ts";
import { compileRecipes } from "../server/plan/compile.ts";
import { planTransforms, resolvePart, strokeMap } from "../server/plan/resolve.ts";
import { samplePart, shiftShape, touchParents } from "../server/plan/touch.ts";

const heart: [number, number][] = [
  [0, -0.15], [0, 0.15], [0.25, 0.55], [0.55, 0.85], [0.75, 0.95], [0.9, 0.85], [0.95, 0.65], [0.9, 0.4], [0.75, 0.15], [0.55, -0.05],
  [0.35, -0.2], [0.15, -0.3], [0, -0.35], [-0.15, -0.3], [-0.35, -0.2], [-0.55, -0.05], [-0.75, 0.15], [-0.9, 0.4], [-0.95, 0.65],
  [-0.9, 0.85], [-0.75, 0.95], [-0.55, 0.85], [-0.25, 0.55],
];
const strokes: Stroke[] = [{ id: "s1", points: heart.map(([x, y]) => [x, y]) } as Stroke];

/** a recipe and its compiled part, as compileRecipes leaves them for a custom piece */
function piece(id: string, name: string, shapes: Shape[], over: Partial<Recipe> = {}): { rc: Recipe; part: Part } {
  const rc: Recipe = { id, name, strokes: [], make: "custom", color: "#c93a35", finish: "glossy", shapes, on: "balloon", ...over };
  const part: Part = { id, name, shapes: [...shapes], color: rc.color, finish: rc.finish, on: rc.on, pivot: [0, 0, 0], scale: [`${id}__size`, `${id}__size`, `${id}__size`] };
  return { rc, part };
}

function heartBalloon(extra: { rc: Recipe; part: Part }[], balloonScale = 1): { plan: Plan; recipes: Recipe[]; values: Record<string, number> } {
  const body: Shape = { type: "inflate", plane: "XY", points: heart, depth: 1.2, offset: 0 };
  const rc: Recipe = { id: "balloon", name: "Balloon", strokes: ["s1"], make: "custom", color: "#e0453f", finish: "glossy", shapes: [body] };
  const part: Part = { id: "balloon", name: "Balloon", shapes: [body], color: rc.color, finish: rc.finish, pivot: [0, 0.3, 0], scale: ["balloon__size", "balloon__size", "balloon__size"] };
  const values: Record<string, number> = { balloon__size: balloonScale };
  for (const e of extra) values[`${e.part.id}__size`] = 1;
  const plan = { title: "Heart balloon", subject: "a heart balloon", view: "front", features: [], params: [], parts: [part, ...extra.map((e) => e.part)] } as unknown as Plan;
  return { plan, recipes: [rc, ...extra.map((e) => e.rc)], values };
}

function worldBox(plan: Plan, values: Record<string, number>, id: string) {
  const t = planTransforms(plan, values).get(id)!;
  const p = plan.parts.find((x) => x.id === id)!;
  const pts = samplePart(resolvePart(p, values, strokeMap(strokes), t).concrete, t);
  const k = (i: number) => pts.map((q) => q[i]!);
  return { lo: [0, 1, 2].map((i) => Math.min(...k(i))), hi: [0, 1, 2].map((i) => Math.max(...k(i))) };
}

const neckShapes = (): Shape[] => [{ type: "cylinder", start: [0, -0.88, 0], end: [0, -0.6, 0], radius: 0.11, radiusEnd: 0.05 }];
const knotShapes = (): Shape[] => [{ type: "ellipsoid", center: [0, -0.9, 0], radii: [0.07, 0.07, 0.07] }];
const stringShapes = (): Shape[] => [{ type: "cylinder", start: [0, -2.4, 0], end: [0, -0.62, 0], radius: 0.02 }];

test("a neck, knot and string under a heart's tip rise together until the neck meets it", () => {
  const { plan, recipes, values } = heartBalloon([piece("neck", "Neck", neckShapes()), piece("knot", "Knot", knotShapes()), piece("string", "String", stringShapes())]);
  const before = { neck: worldBox(plan, values, "neck"), knot: worldBox(plan, values, "knot") };
  const moved = touchParents(plan, recipes, strokes, values);
  assert.deepEqual(moved.sort(), ["knot", "neck", "string"]);
  const neck = worldBox(plan, values, "neck");
  // the neck's top now reaches into the heart's tip (y -0.35), a little overlap, nothing sideways
  assert.ok(neck.hi[1]! > -0.35 && neck.hi[1]! < -0.3, `neck top ${neck.hi[1]}`);
  assert.ok(Math.abs(neck.lo[0]! - before.neck.lo[0]!) < 1e-6);
  // the group moved as one: the knot keeps its place under the neck
  const rise = neck.hi[1]! - before.neck.hi[1]!;
  assert.ok(Math.abs(worldBox(plan, values, "knot").hi[1]! - before.knot.hi[1]! - rise) < 1e-6);
  // recipes and parts carry the same numbers (a later recompile keeps the fix)
  const rc = recipes.find((r) => r.id === "neck")!;
  assert.deepEqual(rc.shapes, plan.parts.find((p) => p.id === "neck")!.shapes);
  // a second pass finds nothing left to fix
  assert.deepEqual(touchParents(plan, recipes, strokes, values), []);
});

test("with the balloon scaled, the pieces still end up touching it", () => {
  const { plan, recipes, values } = heartBalloon([piece("neck", "Neck", neckShapes())], 0.7);
  assert.deepEqual(touchParents(plan, recipes, strokes, values), ["neck"]);
  const balloon = worldBox(plan, values, "balloon");
  const neck = worldBox(plan, values, "neck");
  assert.ok(neck.hi[1]! > balloon.lo[1]! && neck.hi[1]! < balloon.lo[1]! + 0.05, `neck top ${neck.hi[1]} vs tip ${balloon.lo[1]}`);
});

test("sparks, decorations and free-standing pieces keep their places; touching pieces don't move", () => {
  const sparks = piece("sparks", "Sparks", [{ type: "ellipsoid", center: [0, 1.4, 0], radii: [0.04, 0.04, 0.04] }]);
  const shadow = piece("shadow", "Shadow", [{ type: "ellipsoid", center: [0, -1.6, 0], radii: [0.5, 0.02, 0.3] }]);
  const confetti = piece("confetti", "Confetti", [{ type: "ellipsoid", center: [0.2, 0.3, 0.9], radii: [0.05, 0.05, 0.02] }]);
  const stand = piece("stand", "Stand", [{ type: "cylinder", start: [0, -1.5, -0.4], end: [0, -0.6, -0.4], radius: 0.05 }], { on: undefined });
  stand.part.on = undefined;
  // a ring around the balloon already surrounds it
  const ring = piece("ring", "Ring", [{ type: "torus", center: [0, 0.3, 0], axis: "y", radius: 1.3, thickness: 0.03 }]);
  const { plan, recipes, values } = heartBalloon([sparks, shadow, confetti, stand, ring]);
  const before = JSON.stringify(plan.parts);
  assert.deepEqual(touchParents(plan, recipes, strokes, values), []);
  assert.equal(JSON.stringify(plan.parts), before);
});

test("only groups that hold a focused part move", () => {
  const { plan, recipes, values } = heartBalloon([piece("neck", "Neck", neckShapes())]);
  assert.deepEqual(touchParents(plan, recipes, strokes, values, { focus: new Set(["something_else"]) }), []);
  assert.deepEqual(touchParents(plan, recipes, strokes, values, { focus: new Set(["neck"]) }), ["neck"]);
});

test("shifting an outline moves it within its own plane and along its normal", () => {
  const s = shiftShape({ type: "extrude", plane: "XZ", points: [[0, 0], [1, 0], [1, 1]], depth: 0.1, offset: 0.2 } as Shape, [0.1, 0.3, -0.2]);
  assert.deepEqual((s as { points: number[][] }).points, [[0.1, -0.2], [1.1, -0.2], [1.1, 0.8]]);
  assert.equal((s as { offset: number }).offset, 0.5);
});

test("a compiled plan with a neck below a drawn heart comes out joined", () => {
  const raw = {
    title: "Heart balloon",
    subject: "a heart-shaped balloon",
    view: "front",
    parts: [
      { id: "balloon", name: "Balloon", strokes: ["s1"], make: "puff", color: "#e0453f" },
      { id: "neck", name: "Neck", strokes: [], make: "custom", on: "balloon", color: "#c93a35", shapes: neckShapes() },
    ],
  };
  const { plan, recipes, warnings } = compileRecipes(raw, strokes);
  const values = Object.fromEntries(plan.params.map((p) => [p.id, p.value]));
  const balloon = worldBox(plan, values, "balloon");
  const neck = worldBox(plan, values, "neck");
  assert.ok(neck.hi[1]! >= balloon.lo[1]! - 0.005, `neck top ${neck.hi[1]} vs tip ${balloon.lo[1]}`);
  assert.ok(warnings.some((w) => w.startsWith("touch: neck")));
  assert.deepEqual(recipes.find((r) => r.id === "neck")!.shapes, plan.parts.find((p) => p.id === "neck")!.shapes);
});
