/**
 * Things that fill a container (coffee in a mug, soup in a bowl, water in a glass) are shaped
 * from the container's real inside and get a fill level (server/plan/fill.ts). No network,
 * no Blender. Run: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Part, Plan, Shape, Stroke } from "../shared/plan.ts";
import type { Recipe } from "../shared/recipe.ts";
import { innerProfile, type Pt } from "../shared/geometry.ts";
import { compileRecipe, compileRecipes, newBBoxCache, refreshFills } from "../server/plan/compile.ts";
import { isFillRecipe } from "../server/plan/fill.ts";
import { defaultValues, planTransforms, resolvePart, strokeMap } from "../server/plan/resolve.ts";
import { sampleShape, samplePart, touchParents } from "../server/plan/touch.ts";

type V3 = [number, number, number];

/** a mug drawn from the side, as the photo picker outlines one: a closed box, x -0.99..0.43, y -0.8..0.81 */
const mugStroke: Stroke = {
  id: "s1",
  points: [
    [-0.99, -0.8], [-0.3, -0.8], [0.43, -0.8], [0.43, 0], [0.43, 0.81], [-0.3, 0.81], [-0.99, 0.81], [-0.99, 0], [-0.99, -0.8],
  ],
} as Stroke;

const cup = (over: Partial<Recipe> = {}): Recipe => ({
  id: "body", name: "Mug body", role: "main cup", strokes: ["s1"], make: "round", axis: "y", hollow: true, color: "#8fd4d4", finish: "ceramic", ...over,
});

/** what the model wrote for "fill it with hot coffee" on the bad mug: a square slab wider than the mug, above its rim */
const tooWideCoffee = (over: Partial<Recipe> = {}): Recipe => ({
  id: "coffee", name: "Coffee", role: "liquid surface", strokes: [], make: "custom", on: "body", color: "#5a3218", finish: "glossy",
  shapes: [{ type: "extrude", plane: "XZ", points: [[-1.25, 0.8], [0.7, 0.8], [0.7, -0.8], [-1.25, -0.8]], depth: 0.06, offset: 0.95 }],
  ...over,
});

function compileMug(parts: Recipe[], strokes: Stroke[] = [mugStroke]) {
  const out = compileRecipes({ title: "Mug", subject: "a mug", view: "side", parts }, strokes);
  return { ...out, values: defaultValues(out.plan.params), strokes };
}

/** The resolved lathe of a part (plan frame, before its transform). */
function latheOf(plan: Plan, id: string, values: Record<string, number>, strokes: Stroke[]) {
  const part = plan.parts.find((p) => p.id === id)!;
  const shape = resolvePart(part, values, strokeMap(strokes)).concrete.shapes.find((s) => s.type === "lathe")!;
  return shape as { center: V3; profile: Pt[]; wall: number };
}

/** The container's outer radius at a height (its profile is a function of height). */
function outerAt(profile: Pt[], h: number): number | null {
  for (let i = 0; i + 1 < profile.length; i++) {
    const [r0, h0] = profile[i]!,
      [r1, h1] = profile[i + 1]!;
    if (h >= Math.min(h0, h1) - 1e-9 && h <= Math.max(h0, h1) + 1e-9) return h1 === h0 ? Math.max(r0, r1) : r0 + ((r1 - r0) * (h - h0)) / (h1 - h0);
  }
  return null;
}

function distToProfile(r: number, h: number, profile: Pt[]): number {
  let best = Infinity;
  for (let i = 0; i + 1 < profile.length; i++) {
    const [ar, ah] = profile[i]!,
      [br, bh] = profile[i + 1]!;
    const t = Math.max(0, Math.min(1, ((r - ar) * (br - ar) + (h - ah) * (bh - ah)) / ((br - ar) ** 2 + (bh - ah) ** 2 || 1e-12)));
    best = Math.min(best, Math.hypot(r - ar - t * (br - ar), h - ah - t * (bh - ah)));
  }
  return best;
}

/**
 * Every surface point of the fill, in the container's own frame (the fill takes the container's
 * transform), lies inside the container's inner wall and below its rim.
 */
function assertInside(plan: Plan, values: Record<string, number>, strokes: Stroke[], fillId: string, hostId: string) {
  const host = latheOf(plan, hostId, values, strokes);
  const fill = plan.parts.find((p) => p.id === fillId)!;
  const pts = resolvePart(fill, values, strokeMap(strokes)).concrete.shapes.flatMap(sampleShape);
  assert.ok(pts.length > 50, "the fill has a surface");
  const hs = host.profile.map((p) => p[1]);
  const rim = host.center[1] + Math.max(...hs);
  const bottom = host.center[1] + Math.min(...hs);
  let top = -Infinity;
  for (const [x, y, z] of pts) {
    const h = y - host.center[1];
    const r = Math.hypot(x - host.center[0], z - host.center[2]);
    const outer = outerAt(host.profile, h);
    assert.ok(outer !== null, `fill point at y ${y.toFixed(3)} outside the cup's height ${bottom.toFixed(3)}..${rim.toFixed(3)}`);
    assert.ok(r < outer! - host.wall, `fill point r ${r.toFixed(4)} at y ${y.toFixed(3)} pokes through the wall (inner ${(outer! - host.wall).toFixed(4)})`);
    assert.ok(distToProfile(r, h, host.profile) >= host.wall, `fill point (${r.toFixed(3)}, ${y.toFixed(3)}) inside the wall`);
    top = Math.max(top, y);
  }
  assert.ok(top < rim, `fill top ${top} above the rim ${rim}`);
  return { top, bottom: Math.min(...pts.map((p) => p[1]!)), radius: Math.max(...pts.map(([x, , z]) => Math.hypot(x - host.center[0], z - host.center[2]))) };
}

test("coffee the model made wider than the mug and above its rim ends up inside, below the rim", () => {
  const { plan, recipes, values, strokes } = compileMug([cup(), tooWideCoffee()]);
  const coffee = plan.parts.find((p) => p.id === "coffee")!;
  assert.equal(coffee.on, "body");
  assert.equal(coffee.follow, "parent");
  assert.equal(coffee.shapes[0]!.type, "lathe", "a round mug gets a round fill, not a box");
  assert.equal(coffee.scale, undefined, "a fill has no size of its own");
  // one control: how full it is, not how big
  const params = plan.params.filter((p) => p.id.startsWith("coffee__"));
  assert.deepEqual(params.map((p) => p.id), ["coffee__fill"]);
  assert.equal(params[0]!.label, "Fill level");
  assert.equal(params[0]!.kind, "factor");
  assert.ok(params[0]!.min > 0 && params[0]!.max === 1);
  // the model's slab sat above the rim: a full cup, a little under the brim
  assert.ok(values.coffee__fill! >= 0.85 && values.coffee__fill! <= 0.92, `level ${values.coffee__fill}`);
  // the recipe keeps what the model wrote; the container is the part it is in
  assert.equal(recipes.find((r) => r.id === "coffee")!.on, "body");
  for (const level of [0.05, values.coffee__fill!, 1, 4, -2]) assertInside(plan, { ...values, coffee__fill: level }, strokes, "coffee", "body");
});

test("Fill level raises the surface between the bottom and the rim and never widens it", () => {
  const { plan, values, strokes } = compileMug([cup(), tooWideCoffee()]);
  const at = (level: number) => assertInside(plan, { ...values, coffee__fill: level }, strokes, "coffee", "body");
  const low = at(0.3),
    high = at(0.9),
    full = at(1),
    over = at(1.25);
  assert.ok(high.top > low.top + 0.5, `surface ${low.top} -> ${high.top}`);
  assert.ok(Math.abs(high.radius - low.radius) < 1e-3, `width ${low.radius} -> ${high.radius}`);
  assert.ok(Math.abs(low.bottom - high.bottom) < 1e-6, "the bottom stays on the floor");
  // the brim at most, whatever value arrives
  assert.ok(full.top > 0.77 && full.top < 0.81, `full ${full.top}`);
  assert.equal(over.top, full.top);
  assert.equal(over.radius, full.radius);
});

test("a mug made wider and shorter carries its coffee along, still inside", () => {
  const { plan, values, strokes } = compileMug([cup(), tooWideCoffee()]);
  const v = { ...values, body__width: 1.6, body__height: 0.55, coffee__fill: 1 };
  const t = planTransforms(plan, v);
  // the coffee takes the mug's whole transform
  assert.deepEqual(t.get("coffee"), t.get("body"));
  // world space: inside the scaled inner wall, below the scaled rim
  const host = latheOf(plan, "body", v, strokes);
  const tb = t.get("body")!;
  const coffee = plan.parts.find((p) => p.id === "coffee")!;
  const pts = samplePart(resolvePart(coffee, v, strokeMap(strokes), t.get("coffee")).concrete, t.get("coffee")!);
  const axis = [tb.pivot[0] + (host.center[0] - tb.pivot[0]) * tb.scale[0], tb.pivot[2] + (host.center[2] - tb.pivot[2]) * tb.scale[2]];
  const innerR = (0.71 - host.wall) * 1.6;
  const rim = tb.pivot[1] + (Math.max(...host.profile.map((p) => p[1])) - tb.pivot[1]) * 0.55;
  for (const [x, y, z] of pts) {
    assert.ok(Math.hypot(x - axis[0]!, z - axis[1]!) < innerR, "inside the wider wall");
    assert.ok(y < rim, `y ${y} below the lower rim ${rim}`);
  }
});

test("coffee added later to a solid cup: the cup is made hollow and the coffee fitted inside", () => {
  // the object as built: a solid cup
  const built = compileMug([cup({ hollow: false })]);
  assert.equal(latheOf(built.plan, "body", built.values, built.strokes).wall, 0);
  // "Add to it" compiles the model's new part against the object, then fits fills
  const ctx = newBBoxCache("side");
  built.recipes.forEach((r, i) => compileRecipe(r, i, built.strokes, ctx, () => {}));
  const out = compileRecipe(tooWideCoffee({ on: undefined }), 1, built.strokes, ctx, () => {})!;
  built.plan.parts.push(out.part);
  built.recipes.push(out.recipe);
  for (const p of out.params) (built.plan.params.push(p), (built.values[p.id] = p.value));
  const model = { plan: built.plan, recipes: built.recipes, strokes: built.strokes, values: built.values };
  const changed = refreshFills(model, ["coffee"]);
  assert.deepEqual(changed.sort(), ["body", "coffee"]);
  assert.ok(latheOf(built.plan, "body", built.values, built.strokes).wall > 0, "the cup is hollow now");
  assert.equal(built.recipes.find((r) => r.id === "body")!.hollow, true);
  const coffee = built.plan.parts.find((p) => p.id === "coffee")!;
  assert.equal(coffee.on, "body", "found by where the model put it");
  assert.equal(coffee.follow, "parent");
  assertInside(built.plan, built.values, built.strokes, "coffee", "body");
  // nothing left to do on a second pass
  assert.deepEqual(refreshFills(model, ["coffee"]).filter((id) => id === "body"), []);
});

test("a bowl with sloping sides: the soup keeps off the wall all the way down", () => {
  const bowl: Stroke = {
    id: "s1",
    points: [[-0.8, 0.4], [-0.74, 0.12], [-0.6, -0.15], [-0.38, -0.34], [0, -0.42], [0.38, -0.34], [0.6, -0.15], [0.74, 0.12], [0.8, 0.4], [-0.8, 0.4]],
  } as Stroke;
  const soup: Recipe = {
    id: "soup", name: "Tomato soup", strokes: [], make: "custom", on: "bowl", color: "#c0392b", finish: "glossy",
    shapes: [{ type: "cylinder", start: [0, 0.2, 0], end: [0, 0.32, 0], radius: 0.9 }],
  };
  const { plan } = compileRecipes({ title: "Bowl", subject: "a soup bowl", view: "side", parts: [{ id: "bowl", name: "Bowl", strokes: ["s1"], make: "round", hollow: true, color: "#eeeeee", finish: "ceramic" }, soup] }, [bowl]);
  const strokes = [bowl];
  const v = defaultValues(plan.params);
  assert.equal(plan.parts.find((p) => p.id === "soup")!.follow, "parent");
  for (const level of [0.1, 0.5, v.soup__fill!, 1]) assertInside(plan, { ...v, soup__fill: level }, strokes, "soup", "bowl");
});

test("steam, beans, a tea bag, a lemon slice or a coffee cup are not fills", () => {
  const rc = (name: string, role?: string): Recipe => ({ id: name.toLowerCase().replace(/ /g, "_"), name, role, strokes: [], make: "custom", on: "body", color: "#fff", finish: "matte", shapes: [] });
  for (const [name, role] of [["Coffee"], ["Hot coffee"], ["Water"], ["Soil"], ["Milk foam"], ["Surface", "coffee surface inside the mug"]] as [string, string?][]) {
    assert.ok(isFillRecipe(rc(name, role)), `${name} fills`);
  }
  for (const [name, role] of [["Steam", "steam rising from the coffee"], ["Coffee beans"], ["Tea bag"], ["Lemon slice", "lemon in the tea"], ["Coffee cup"], ["Ice cubes", "ice in the drink"], ["Straw"], ["Coffee stain"]] as [string, string?][]) {
    assert.ok(!isFillRecipe(rc(name, role)), `${name} is not a fill`);
  }
  // decorations stick to the surface instead
  assert.ok(!isFillRecipe({ ...rc("Chocolate sprinkles"), stick: "surface" }));
});

test("an invented glass (a cylinder) opens at the top and the water fills its inside", () => {
  const glass: Recipe = {
    id: "glass", name: "Glass", strokes: [], make: "custom", color: "#dfefff", finish: "glass",
    shapes: [{ type: "cylinder", start: [1.5, -0.6, 0], end: [1.5, 0.4, 0], radius: 0.3 }],
  };
  const water: Recipe = {
    id: "water", name: "Water", strokes: [], make: "custom", on: "glass", color: "#7fc8ff", finish: "glass",
    shapes: [{ type: "cylinder", start: [1.5, -0.6, 0], end: [1.5, 0.55, 0], radius: 0.45 }],
  };
  const { plan } = compileMug([cup(), glass, water]);
  const v = defaultValues(plan.params);
  const g = plan.parts.find((p) => p.id === "glass")!;
  assert.ok(g.cut?.length === 1 && g.cut[0]!.type === "cylinder", "the glass is hollowed out");
  const w = plan.parts.find((p) => p.id === "water")!;
  assert.equal(w.follow, "parent");
  for (const level of [0.2, 1]) {
    const pts = resolvePart(w, { ...v, water__fill: level }, new Map()).concrete.shapes.flatMap(sampleShape);
    const cutR = Number((resolvePart(g, v, new Map()).concrete.cut![0] as { radius: number }).radius);
    for (const [x, y, z] of pts) {
      assert.ok(Math.hypot(x - 1.5, z) < cutR, `water r ${Math.hypot(x - 1.5, z)} inside the glass's inner wall ${cutR}`);
      assert.ok(y < 0.4 && y > -0.6, `water y ${y} inside the glass`);
    }
  }
});

test("touch leaves the coffee and its mug where the fill put them", () => {
  const { plan, recipes, values, strokes } = compileMug([cup(), tooWideCoffee()]);
  const before = JSON.stringify(plan.parts);
  assert.deepEqual(touchParents(plan, recipes, strokes, values), []);
  assert.equal(JSON.stringify(plan.parts), before);
});

test("innerProfile: the inside of a straight cup, a wall's thickness in, between two heights", () => {
  const prof = innerProfile([[0.5, 0], [0.5, 1]], 0.05, 0.1, 0.6);
  assert.equal(prof[0]![1], 0.1);
  assert.equal(prof[prof.length - 1]![1], 0.6);
  for (const [r] of prof) assert.ok(Math.abs(r - 0.45) < 1e-4, `r ${r}`);
  // a closed bottom keeps the fill a wall's thickness up, starting flat
  const closed = innerProfile([[0, 0], [0.5, 0], [0.5, 1]], 0.05, 0, 0.9);
  assert.ok(closed[0]![1] >= 0.05 && closed[0]![0] > 0.4, JSON.stringify(closed.slice(0, 3)));
  // nothing to fill
  assert.deepEqual(innerProfile([[0.5, 0], [0.5, 1]], 0.05, 0.5, 0.5), []);
});

test("a fill keeps its paint and level when its mug is rebuilt", () => {
  const { plan, recipes, values, strokes } = compileMug([cup(), tooWideCoffee()]);
  const coffee = plan.parts.find((p) => p.id === "coffee")! as Part;
  coffee.color = "#222222";
  values.coffee__fill = 0.4;
  refreshFills({ plan, recipes, strokes, values }, ["body"]);
  const again = plan.parts.find((p) => p.id === "coffee")!;
  assert.equal(again.color, "#222222");
  assert.equal(values.coffee__fill, 0.4);
  assert.equal(again.follow, "parent");
  const s = again.shapes[0] as Extract<Shape, { type: "lathe" }>;
  assert.ok(Array.isArray(s.clip) && typeof s.clip[1] === "string" && s.clip[1].includes("coffee__fill"));
});

test("a sandbox drawn as a box opens at the top and the sand fills its inside", () => {
  const box: Stroke = { id: "s1", points: [[-0.8, -0.3], [0.8, -0.3], [0.8, 0.1], [-0.8, 0.1], [-0.8, -0.3]] } as Stroke;
  const sand: Recipe = {
    id: "sand", name: "Sand", strokes: [], make: "custom", on: "sandbox", color: "#e8d18f", finish: "matte",
    shapes: [{ type: "box", center: [0, 0.05, 0], size: [2, 0.1, 1.4] }],
  };
  const { plan } = compileRecipes({ title: "Sandbox", subject: "a sandbox", view: "side", parts: [{ id: "sandbox", name: "Sandbox", strokes: ["s1"], make: "box", depth: 0.9, color: "#9b6a3c", finish: "wood" }, sand] }, [box]);
  const v = defaultValues(plan.params);
  const sb = plan.parts.find((p) => p.id === "sandbox")!;
  assert.equal(sb.cut?.[0]?.type, "box", "the sandbox is open at the top");
  const s = plan.parts.find((p) => p.id === "sand")!;
  assert.equal(s.follow, "parent");
  const cut = resolvePart(sb, v, strokeMap([box])).concrete.cut![0] as { center: V3; size: V3 };
  for (const level of [0.1, v.sand__fill!, 1, 3]) {
    const got = resolvePart(s, { ...v, sand__fill: level }, strokeMap([box])).concrete.shapes[0] as { center: V3; size: V3 };
    for (const k of [0, 2]) assert.ok(got.size[k]! < cut.size[k]!, `sand ${got.size[k]} inside the opening ${cut.size[k]}`);
    const top = got.center[1] + got.size[1] / 2;
    const floor = got.center[1] - got.size[1] / 2;
    assert.ok(top < 0.1 && floor > cut.center[1] - cut.size[1] / 2, `sand ${floor}..${top} between the floor and the rim`);
  }
});
