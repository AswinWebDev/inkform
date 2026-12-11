/**
 * Generation quality (no network, no Blender): stroke clean-up, equal repeated
 * parts, depth layout of legs and wheels, the clean / hand-drawn flag.
 * Run: npm test
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { asymmetry, cleanOpen, cleanOutline, cleanStroke, closeNearLoop, pathLength } from "../shared/cleanup.ts";
import { normalizeStrokes, type Pt } from "../shared/geometry.ts";
import { partFamilies } from "../shared/links.ts";
import type { Plan, Stroke } from "../shared/plan.ts";
import type { Recipe } from "../shared/recipe.ts";
import { compileRecipe, compileRecipes, newBBoxCache } from "../server/plan/compile.ts";
import { partKind, subjectClass } from "../server/plan/layout.ts";
import { defaultValues, resolvePlan } from "../server/plan/resolve.ts";
import { manifest, type StoredObject } from "../server/store.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const fixture = (name: string) => normalizeStrokes(JSON.parse(fs.readFileSync(path.join(ROOT, "fixtures", "sketches", `${name}.json`), "utf8")).strokes).strokes;

/** Deterministic hand wobble. */
function wobble(pts: Pt[], amp: number, seed = 1): Pt[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  return pts.map(([x, y], i) => [x + Math.sin(i * 0.7 + seed) * amp + rnd() * amp * 0.3, y + Math.cos(i * 0.55 + seed) * amp + rnd() * amp * 0.3] as Pt);
}
const lerp = (a: Pt, b: Pt, n: number): Pt[] => Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / (n - 1), a[1] + ((b[1] - a[1]) * i) / (n - 1)] as Pt);
const polyline = (corners: Pt[], perSide: number, closed = true): Pt[] => {
  const out: Pt[] = [];
  const n = closed ? corners.length : corners.length - 1;
  for (let k = 0; k < n; k++) out.push(...lerp(corners[k]!, corners[(k + 1) % corners.length]!, perSide).slice(0, -1));
  if (!closed) out.push(corners[corners.length - 1]!);
  return out;
};
const circle = (cx: number, cy: number, r: number, n = 60): Pt[] => Array.from({ length: n }, (_, i) => [cx + r * Math.cos((2 * Math.PI * i) / n), cy + r * Math.sin((2 * Math.PI * i) / n)] as Pt);

// ------------------------------------------------------------------ clean-up

test("a wobbly near-vertical line becomes one exact vertical line", () => {
  const raw = wobble(lerp([0.31, 0.4], [0.33, -0.6], 40), 0.006);
  const r = cleanStroke(raw);
  assert.equal(r.kind, "line");
  assert.equal(r.points.length, 2);
  assert.equal(r.points[0]![0], r.points[1]![0], "levelled to vertical");
  assert.ok(Math.abs(r.points[0]![1] - 0.4) < 0.02 && Math.abs(r.points[1]![1] + 0.6) < 0.02, "keeps its ends");
  // a deliberate slant stays slanted
  const slanted = cleanStroke(wobble(lerp([0, 0], [0.4, -1], 40), 0.004));
  assert.equal(slanted.kind, "line");
  assert.notEqual(slanted.points[0]![0], slanted.points[1]![0]);
});

test("near-closed loops close, the pen's overshoot is trimmed, an open C stays open", () => {
  const ring = circle(0, 0, 0.5, 80);
  const overshoot = [...ring, ...ring.slice(0, 6)];
  const closed = closeNearLoop(overshoot);
  assert.equal(closed.closed, true);
  assert.ok(closed.points.length <= 82, "the overshoot past the start is gone");
  const c = circle(0, 0, 0.5, 80).slice(0, 52); // a C with a wide gap
  assert.equal(closeNearLoop(c).closed, false);
});

test("near-circles and near-ellipses snap to perfect ones", () => {
  const r = cleanStroke(wobble(circle(0.2, -0.1, 0.3, 70), 0.008, 3));
  assert.equal(r.kind, "circle");
  const radii = r.points.map(([x, y]) => Math.hypot(x - 0.2, y + 0.1));
  assert.ok(Math.max(...radii) - Math.min(...radii) < 0.02, "one radius all round");
  const e = cleanStroke(wobble(circle(0, 0, 1, 70).map(([x, y]) => [x * 0.6, y * 0.25] as Pt), 0.006, 5));
  assert.equal(e.kind, "ellipse");
});

test("a wobbly box becomes an exact rectangle; a raked window keeps its slant", () => {
  const box = wobble(polyline([[-0.6, 0.2], [0.6, 0.2], [0.6, -0.05], [-0.6, -0.05]], 30), 0.005, 7);
  const r = cleanStroke([...box, ...box.slice(0, 3)]);
  assert.equal(r.kind, "rectangle");
  assert.equal(r.points.length, 4);
  const xs = new Set(r.points.map((p) => p[0].toFixed(4)));
  const ys = new Set(r.points.map((p) => p[1].toFixed(4)));
  assert.equal(xs.size, 2, "vertical sides");
  assert.equal(ys.size, 2, "horizontal sides");
  // a trapezoid whose side leans by ~25 degrees is not squared off
  const trap = wobble(polyline([[-0.3, 0], [-0.15, 0.3], [0.3, 0.3], [0.3, 0]], 30), 0.003, 9);
  const t = cleanStroke([...trap, ...trap.slice(0, 2)]);
  assert.notEqual(t.kind, "rectangle");
  const leftTop = t.points.reduce((best, p) => (p[1] > 0.25 && p[0] < best[0] ? p : best), [9, 9] as Pt);
  assert.ok(leftTop[0] > -0.22, "the raked side stays raked");
});

test("a deliberately rounded square stays rounded (no octagon)", () => {
  // a clearly rounded square (superellipse, exponent ~3): a cushion, a phone, a chair back
  const sq: Pt[] = Array.from({ length: 90 }, (_, i) => {
    const t = (2 * Math.PI * i) / 90;
    const c = Math.cos(t),
      s = Math.sin(t);
    return [Math.sign(c) * Math.abs(c) ** 0.65 * 0.5, Math.sign(s) * Math.abs(s) ** 0.65 * 0.5] as Pt;
  });
  const r = cleanStroke(wobble(sq, 0.004, 11));
  assert.equal(r.kind, "curve");
});

test("curves lose the jitter but keep their shape", () => {
  // an S-curve handle with jitter
  const s: Pt[] = Array.from({ length: 80 }, (_, i) => [i / 79 - 0.5, 0.25 * Math.sin((i / 79) * Math.PI * 2)] as Pt);
  const raw = wobble(s, 0.01, 13);
  const r = cleanOpen(raw);
  assert.equal(r.kind, "curve");
  assert.ok(pathLength(r.points) < pathLength(raw), "jitter removed (shorter path)");
  // stays near the intended curve
  for (const [x, y] of r.points) assert.ok(Math.abs(y - 0.25 * Math.sin((x + 0.5) * Math.PI * 2)) < 0.03);
  // ends are kept (they meet other parts)
  assert.ok(Math.hypot(r.points[0]![0] - raw[0]![0], r.points[0]![1] - raw[0]![1]) < 0.02);
});

test("nearly symmetric outlines become exactly symmetric", () => {
  // a lamp shade drawn a little lopsided
  const shade = wobble(polyline([[-0.2, 0.4], [0.21, 0.4], [0.42, 0], [-0.4, 0]], 25), 0.004, 17);
  const r = cleanOutline([shade], { symmetry: true });
  assert.equal(r.symmetric, "x");
  assert.ok(asymmetry(r.points, "x", (Math.min(...r.points.map((p) => p[0])) + Math.max(...r.points.map((p) => p[0]))) / 2) < 0.002);
  // a car window leaning forward is not symmetric and is left alone
  const win = cleanOutline([wobble(polyline([[0, 0], [0, 0.3], [0.35, 0.3], [0.6, 0]], 25), 0.003, 19)], { symmetry: true });
  assert.ok(!win.symmetric);
});

test("clean-up never breaks a fixture: every stroke stays near what was drawn", () => {
  for (const f of fs.readdirSync(path.join(ROOT, "fixtures", "sketches")).filter((x) => x.endsWith(".json"))) {
    for (const s of fixture(f.replace(".json", ""))) {
      const r = cleanStroke(s.points as Pt[]);
      assert.ok(r.points.length >= 2, `${f} ${s.id}`);
      assert.ok(r.points.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)));
      const xs = s.points.map((p) => p[0]),
        ys = s.points.map((p) => p[1]);
      const size = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
      // every cleaned point lies near the drawn stroke
      for (const p of r.points) {
        const d = Math.min(...s.points.map((q) => Math.hypot(q[0] - p[0], q[1] - p[1])));
        assert.ok(d < Math.max(0.09 * size, 0.03), `${f} ${s.id} strays ${d.toFixed(3)}`);
      }
    }
  }
});

// ------------------------------------------------------------------ layout

const tableReply = (extra: Record<string, unknown> = {}) => ({
  subject: "a table with four legs",
  title: "Table",
  view: "front",
  features: [{ text: "Four legs", parts: ["leg_1", "leg_2", "leg_3", "leg_4"] }],
  ambiguity: null,
  parts: [
    { id: "top", name: "Table top", strokes: ["s1"], make: "box", depth: 0.3, color: "#8a5a3a", finish: "wood" },
    ...["s2", "s3", "s4", "s5"].map((s, i) => ({ id: `leg_${i + 1}`, name: `Leg ${i + 1}`, strokes: [s], make: "tube", on: "top", anchor: "top", color: "#6b4528", finish: "wood" })),
  ],
  ...extra,
});

interface TubeShape {
  type: string;
  points: [number, number, number][];
  radius: number;
}
const legTube = (plan: Plan, strokes: Stroke[], id: string) => {
  const r = resolvePlan(plan, defaultValues(plan.params), strokes).find((x) => x.concrete.id === id)!;
  return r.concrete.shapes[0] as unknown as TubeShape;
};

test("a table drawn with four legs in a row gets straight, equal legs at its four corners", () => {
  const strokes = fixture("table");
  const { plan, recipes } = compileRecipes(tableReply(), strokes);
  const legs = recipes.filter((r) => r.id.startsWith("leg_"));
  assert.equal(legs.length, 4);
  const front = legs.filter((r) => (r.z ?? 0) > 0.05).map((r) => r.id).sort();
  const back = legs.filter((r) => (r.z ?? 0) < -0.05).map((r) => r.id).sort();
  assert.deepEqual(front, ["leg_1", "leg_4"], "the outer legs are the front pair");
  assert.deepEqual(back, ["leg_2", "leg_3"], "the inner legs are the back pair");
  // the top got the depth of a table, and the legs stand inside it
  const top = recipes.find((r) => r.id === "top")!;
  assert.ok(top.depth! >= 0.55 * 1.9, `table depth ${top.depth}`);
  for (const l of legs) assert.ok(Math.abs(l.z!) < top.depth! / 2, "legs are under the top");
  const topBox = resolvePlan(plan, defaultValues(plan.params), strokes).find((x) => x.concrete.id === "top")!.concrete.shapes[0] as unknown as { center: number[]; size: number[] };
  const underside = topBox.center[1]! - topBox.size[1]! / 2;
  const tubes = Object.fromEntries(legs.map((l) => [l.id, legTube(plan, strokes, l.id)]));
  const bottoms: number[] = [];
  for (const [id, t] of Object.entries(tubes)) {
    const xs = t.points.map((p) => p[0]);
    assert.ok(Math.max(...xs) - Math.min(...xs) < 1e-3, `${id} is straight and upright`);
    const ys = t.points.map((p) => p[1]);
    bottoms.push(Math.min(...ys));
    const topEnd = Math.max(...ys);
    assert.ok(topEnd > underside && topEnd < underside + topBox.size[1]!, `${id} meets the table top (no gap, no poke-through)`);
  }
  assert.ok(Math.max(...bottoms) - Math.min(...bottoms) < 1e-3, "all legs stand on one floor line");
  assert.equal(new Set(Object.values(tubes).map((t) => t.radius)).size, 1, "equal thickness");
  // each back leg stands right behind its front leg
  const x = (id: string) => tubes[id]!.points[0]![0];
  assert.ok(Math.abs(x("leg_2") - x("leg_1")) < 1e-3 && Math.abs(x("leg_3") - x("leg_4")) < 1e-3);
  // and the legs still share their controls
  assert.equal(partFamilies(plan.parts).length, 1);
});

test("the layout is stable when an object is compiled again from its own recipes", () => {
  const strokes = fixture("table");
  const first = compileRecipes(tableReply(), strokes);
  const again = compileRecipes({ ...first.plan, parts: first.recipes }, strokes);
  const pick = (rs: Recipe[]) => rs.map((r) => ({ id: r.id, z: r.z, mirror: r.mirror, fit: r.fit, thickness: r.thickness, depth: r.depth }));
  assert.deepEqual(pick(again.recipes), pick(first.recipes));
});

test("a part edited on its own keeps its layout (fit travels with the recipe)", () => {
  const strokes = fixture("table");
  const { plan, recipes } = compileRecipes(tableReply(), strokes);
  const ctx = newBBoxCache(plan.view, true);
  recipes.forEach((r, i) => r.id !== "leg_2" && compileRecipe(r, i, strokes, ctx, () => {}));
  const alone = compileRecipe(recipes.find((r) => r.id === "leg_2")!, 9, strokes, ctx, () => {})!;
  const full = plan.parts.find((p) => p.id === "leg_2")!;
  assert.deepEqual(alone.part.shapes, full.shapes);
  assert.deepEqual(alone.part.pivot, full.pivot);
});

test("four legs bundled into one part become four legs", () => {
  const strokes = fixture("table");
  const reply = tableReply({
    features: [{ text: "Four legs", parts: ["legs"] }],
    parts: [
      { id: "top", name: "Table top", strokes: ["s1"], make: "box", depth: 0.5, color: "#8a5a3a", finish: "wood" },
      { id: "legs", name: "Legs", strokes: ["s2", "s3", "s4", "s5"], make: "tube", on: "top", color: "#6b4528", finish: "wood" },
    ],
  });
  const { plan, recipes } = compileRecipes(reply, strokes);
  const legs = recipes.filter((r) => r.id.startsWith("legs_"));
  assert.equal(legs.length, 4);
  assert.deepEqual(plan.features[0]!.parts.sort(), legs.map((l) => l.id).sort(), "features follow the split");
  assert.equal(legs.filter((l) => (l.z ?? 0) > 0).length, 2);
  assert.equal(partKind(legs[0]!.name), "leg");
  // a trunk drawn as two parallel lines stays one tube
  const tree = compileRecipes(
    { subject: "tree", title: "Tree", view: "front", parts: [{ id: "crown", name: "Crown", strokes: ["s1"], make: "puff", color: "#3a7a3a", finish: "matte" }, { id: "trunk", name: "Trunk", strokes: ["s2", "s3"], make: "tube", on: "crown", color: "#6b4528", finish: "wood" }] },
    fixture("tree"),
  );
  assert.equal(tree.recipes.length, 2);
});

test("a chair seen from the front: two drawn legs are mirrored to the back, invented ones dropped", () => {
  const strokes = fixture("chair");
  const reply = {
    subject: "a chair",
    title: "Chair",
    view: "front",
    features: [{ text: "Tall back", parts: ["back"] }],
    parts: [
      { id: "back", name: "Backrest", strokes: ["s1"], make: "puff", depth: 0.25, color: "#a0522d", finish: "fabric" },
      { id: "seat", name: "Seat", strokes: ["s2"], make: "puff", depth: 0.2, color: "#a0522d", finish: "fabric" },
      { id: "leg_l", name: "Left front leg", strokes: ["s3"], make: "tube", on: "seat", z: 0.2, color: "#5a3a20", finish: "wood" },
      { id: "leg_r", name: "Right front leg", strokes: ["s4"], make: "tube", on: "seat", z: 0.2, color: "#5a3a20", finish: "wood" },
      { id: "leg_bl", name: "Left back leg", strokes: [], make: "custom", on: "seat", shapes: [{ type: "cylinder", start: [-0.4, -0.2, -0.2], end: [-0.4, -1, -0.2], radius: 0.03 }], color: "#5a3a20", finish: "wood" },
    ],
  };
  const { recipes, warnings } = compileRecipes(reply, strokes);
  assert.ok(!recipes.some((r) => r.id === "leg_bl"), "the invented far leg is replaced by the mirror");
  assert.ok(warnings.some((w) => w.includes("invented")));
  const legs = recipes.filter((r) => r.id.startsWith("leg_"));
  for (const l of legs) assert.equal(l.mirror, "z");
  const seat = recipes.find((r) => r.id === "seat")!;
  assert.equal(seat.make, "flat", "a seat read edge-on as a cushion is built as a slab");
  assert.ok(seat.thickness! > 0.5, `seat depth ${seat.thickness}`);
  for (const l of legs) assert.ok(l.z! > 0.1 && l.z! < seat.thickness! / 2);
  const back = recipes.find((r) => r.id === "back")!;
  assert.ok(back.z! < -seat.thickness! / 4, "the back stands at the back of the seat");
});

test("a car drawn from the side gets wheels on both sides of a car-wide body", () => {
  const strokes = fixture("car2");
  const reply = {
    subject: "a small car",
    title: "Car",
    view: "side",
    features: [],
    parts: [
      { id: "body", name: "Body", strokes: ["s1"], make: "body", axis: "x", depth: 0.85, color: "#b03030", finish: "glossy" },
      { id: "wheel_front", name: "Front wheel", strokes: ["s3"], make: "disc", thickness: 0.12, z: 0.6, color: "#222222", finish: "rubber" },
      { id: "wheel_rear", name: "Rear wheel", strokes: ["s2"], make: "disc", thickness: 0.12, z: 0.6, color: "#222222", finish: "rubber" },
      { id: "window", name: "Window", strokes: ["s4"], make: "flat", thickness: 0.02, z: 0.9, color: "#88aacc", finish: "glass" },
    ],
  };
  const { recipes, plan } = compileRecipes(reply, strokes);
  const body = recipes.find((r) => r.id === "body")!;
  assert.equal(body.section, "round");
  assert.ok(body.depth! >= 1.25);
  const bodyH = Math.max(...strokes[0]!.points.map((p) => p[1])) - Math.min(...strokes[0]!.points.map((p) => p[1]));
  for (const id of ["wheel_front", "wheel_rear"]) {
    const w = recipes.find((r) => r.id === id)!;
    assert.equal(w.mirror, "z");
    assert.ok(w.z! > 0 && w.z! <= (bodyH * body.depth!) / 2 + 0.05, `${id} sits at the body's side, not floating (${w.z})`);
  }
  // equal wheels on one ground line
  const discs = resolvePlan(plan, defaultValues(plan.params), strokes)
    .filter((r) => r.concrete.id.startsWith("wheel"))
    .map((r) => r.concrete.shapes[0] as unknown as { start: number[]; radius: number });
  assert.ok(Math.abs(discs[0]!.radius - discs[1]!.radius) <= 1e-3, "same size (to the compiler's rounding)");
  assert.ok(Math.abs(discs[0]!.start[1]! - discs[0]!.radius - (discs[1]!.start[1]! - discs[1]!.radius)) <= 2e-3, "on one ground line");
  // the window lies on the (now wider) body and is mirrored to the far side
  const win = recipes.find((r) => r.id === "window")!;
  assert.equal(win.mirror, "z");
  assert.ok(win.z! < 0.9 && win.z! > 0.2, `window on the body surface (${win.z})`);
});

test("people and bikes keep their two legs / wheels in the drawing plane", () => {
  assert.equal(subjectClass("a stick figure person").furniture || subjectClass("a stick figure person").quadruped, false);
  assert.equal(subjectClass("a bicycle").vehicle, false);
  assert.equal(subjectClass("a red sports car").car, true);
  const strokes = fixture("chair");
  const reply = {
    subject: "a person",
    title: "Person",
    view: "front",
    parts: [
      { id: "body", name: "Body", strokes: ["s2"], make: "puff", color: "#aaaaaa", finish: "matte" },
      { id: "leg_l", name: "Left leg", strokes: ["s3"], make: "tube", on: "body", color: "#333333", finish: "matte" },
      { id: "leg_r", name: "Right leg", strokes: ["s4"], make: "tube", on: "body", color: "#333333", finish: "matte" },
    ],
  };
  const { recipes } = compileRecipes(reply, strokes);
  for (const l of recipes.filter((r) => r.id.startsWith("leg"))) {
    assert.equal(l.mirror ?? null, null);
    assert.equal(l.z ?? 0, 0);
  }
});

// ------------------------------------------------------------------ clean / hand-drawn

test("hand-drawn mode keeps the exact strokes; clean mode embeds the cleaned ones", () => {
  const strokes = fixture("table");
  const clean = compileRecipes(tableReply(), strokes);
  const hand = compileRecipes(tableReply(), strokes, { clean: false });
  assert.equal(clean.plan.clean, true);
  assert.equal(hand.plan.clean, false);
  const topClean = clean.plan.parts.find((p) => p.id === "top")!;
  assert.ok(topClean.shapes.length === 1);
  // hand-drawn legs follow the drawn wobble: their tube is not a straight line
  const t = legTube(hand.plan, strokes, "leg_1");
  const xs = t.points.map((p) => p[0]);
  assert.ok(Math.max(...xs) - Math.min(...xs) > 0.005, "the wobble is kept");
  // but depth layout still applies: no fence
  assert.ok(hand.recipes.some((r) => (r.z ?? 0) < 0) && hand.recipes.some((r) => (r.z ?? 0) > 0));
  // the original strokes are never changed
  assert.deepEqual(strokes, fixture("table"));
  // the manifest tells the browser which mode the object is in
  const obj = { id: "testobj01", plan: hand.plan, recipes: hand.recipes, values: defaultValues(hand.plan.params), strokes, parts: {}, createdAt: 0, rev: 1 } as unknown as StoredObject;
  assert.equal(manifest(obj).clean, false);
  assert.equal(manifest({ ...obj, plan: clean.plan } as StoredObject).clean, true);
  assert.deepEqual(manifest(obj).sketch.strokes, strokes, "Compare with drawing still shows the originals");
});

test("cleaned paths reach Blender bounded, and only through the compiler", () => {
  const strokes = fixture("chair2");
  const { plan } = compileRecipes(
    { subject: "chair", title: "Chair", view: "side", parts: [{ id: "seat", name: "Seat", strokes: ["s1"], make: "flat", thickness: 0.6, color: "#8a5a3a", finish: "wood" }] },
    strokes,
  );
  const shape = plan.parts[0]!.shapes[0] as { paths?: number[][][]; smooth?: boolean };
  assert.ok(shape.paths?.length, "the cleaned outline travels with the shape");
  assert.equal(shape.smooth, false, "a cleaned outline is not splined again (keeps exact corners)");
  // a tampered plan cannot send unbounded numbers to Blender
  (shape.paths![0]![0] as number[])[0] = 1e9;
  const resolved = resolvePlan(plan, defaultValues(plan.params), strokes)[0]!.concrete.shapes[0] as { points: number[][] };
  assert.ok(resolved.points.every(([x, y]) => Math.abs(x!) <= 12 && Math.abs(y!) <= 12));
});

test("details the model placed in depth still sit on their host's real surface", () => {
  const strokes = fixture("house");
  const reply = {
    subject: "a cartoon house",
    title: "House",
    view: "front",
    parts: [
      { id: "walls", name: "House body", strokes: ["s1"], make: "body", axis: "y", depth: 0.9, section: "round", color: "#ddccaa", finish: "matte" },
      { id: "roof", name: "Roof", strokes: ["s2"], make: "round", on: "walls", color: "#aa3322", finish: "matte" },
      { id: "door", name: "Door", strokes: ["s3"], make: "flat", thickness: 0.06, z: 0.42, on: "walls", color: "#663311", finish: "wood" },
      { id: "fin", name: "Ridge", strokes: ["s4"], make: "flat", thickness: 0.04, z: 0, on: "walls", color: "#663311", finish: "wood" },
    ],
  };
  const { recipes } = compileRecipes(reply, strokes);
  const xs = strokes[0]!.points.map((p) => p[0]);
  const half = ((Math.max(...xs) - Math.min(...xs)) * 0.9) / 2;
  const door = recipes.find((r) => r.id === "door")!;
  assert.ok(door.z! > half * 0.8 && door.z! < half + 0.1, `the door is on the wall (${door.z}, wall at ~${half.toFixed(2)})`);
  assert.equal(recipes.find((r) => r.id === "fin")!.z, 0, "a part in the middle plane stays there");
});

test("furniture seen from the side: the chair back spans the seat's width", () => {
  const strokes = fixture("chair2");
  const reply = {
    subject: "a chair",
    title: "Chair",
    view: "side",
    parts: [
      { id: "seat", name: "Seat", strokes: ["s1"], make: "box", depth: 0.9, color: "#8a5a3a", finish: "wood" },
      { id: "back", name: "Backrest", strokes: ["s2"], make: "flat", thickness: 0.06, z: -0.4, color: "#8a5a3a", finish: "wood" },
      { id: "front_leg", name: "Front leg", strokes: ["s3"], make: "tube", on: "seat", color: "#6b4528", finish: "wood" },
      { id: "back_leg", name: "Back leg", strokes: ["s4"], make: "tube", on: "seat", color: "#6b4528", finish: "wood" },
    ],
  };
  const { recipes } = compileRecipes(reply, strokes);
  const back = recipes.find((r) => r.id === "back")!;
  const seat = recipes.find((r) => r.id === "seat")!;
  assert.equal(back.thickness, seat.depth);
  assert.equal(back.z ?? 0, seat.z ?? 0);
  for (const id of ["front_leg", "back_leg"]) assert.equal(recipes.find((r) => r.id === id)!.mirror, "z");
});

test("a tree's crown is round in depth and its trunk as thick as drawn", () => {
  const strokes = fixture("tree");
  const reply = {
    subject: "a tree",
    title: "Tree",
    view: "front",
    parts: [
      { id: "crown", name: "Crown", strokes: ["s1"], make: "puff", depth: 0.5, color: "#3a7a3a", finish: "matte" },
      { id: "trunk", name: "Trunk", strokes: ["s2", "s3"], make: "tube", thickness: 0.02, on: "crown", color: "#6b4528", finish: "wood" },
    ],
  };
  const { plan, recipes } = compileRecipes(reply, strokes);
  const xs = strokes[0]!.points.map((p) => p[0]);
  assert.ok(recipes.find((r) => r.id === "crown")!.depth! > 0.75 * (Math.max(...xs) - Math.min(...xs)));
  const trunk = resolvePlan(plan, defaultValues(plan.params), strokes).find((r) => r.concrete.id === "trunk")!.concrete.shapes[0] as unknown as TubeShape;
  const spacing = Math.abs(strokes[2]!.points[0]![0] - strokes[1]!.points[0]![0]);
  assert.ok(trunk.radius > spacing * 0.35, `trunk radius ${trunk.radius} for lines ${spacing.toFixed(3)} apart`);
});

test("model over-reach is undone: boxy fish, folded front-view fins, buried eyes", () => {
  const rocket = compileRecipes(
    {
      subject: "a toy rocket",
      title: "Rocket",
      view: "front",
      parts: [
        { id: "body", name: "Body", strokes: ["s1"], make: "body", axis: "y", depth: 0.9, section: "round", color: "#cccccc", finish: "metal" },
        { id: "left_fin", name: "Left Fin", strokes: ["s3"], make: "fold", hinge: "right", mirror: "z", on: "body", color: "#cc3333", finish: "glossy" },
        { id: "right_fin", name: "Right Fin", strokes: ["s4"], make: "fold", hinge: "left", mirror: "z", on: "body", color: "#cc3333", finish: "glossy" },
      ],
    },
    fixture("rocket"),
  );
  assert.equal(rocket.recipes[0]!.section, undefined, "a rocket keeps a round body");
  for (const id of ["left_fin", "right_fin"]) {
    const fin = rocket.recipes.find((r) => r.id === id)!;
    assert.equal(fin.make, "flat", "fins drawn left and right of a front view lie in the drawing plane");
    assert.equal(fin.mirror, null);
  }
  // a car keeps its boxy section
  const car = compileRecipes({ subject: "a car", title: "Car", view: "side", parts: [{ id: "body", name: "Body", strokes: ["s1"], make: "body", section: "round", color: "#b03030", finish: "glossy" }] }, fixture("car2"));
  assert.equal(car.recipes[0]!.section, "round");
  // an eye the model put inside the body (no "on") comes out to its surface
  const fish = compileRecipes(
    {
      subject: "a fish",
      title: "Fish",
      view: "side",
      parts: [
        { id: "body", name: "Body", strokes: ["s1"], make: "body", axis: "x", depth: 1.2, color: "#3366aa", finish: "glossy" },
        { id: "eye", name: "Eye", strokes: ["s4"], make: "ball", depth: 0.5, z: 0.05, mirror: "z", color: "#111111", finish: "glossy" },
      ],
    },
    fixture("fish"),
  );
  const eye = fish.recipes.find((r) => r.id === "eye")!;
  assert.ok(eye.z! > 0.1, `the eye sits on the body's surface (${eye.z})`);
  assert.equal(eye.on, "body");
});
