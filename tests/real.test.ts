/**
 * "Real shape" rebuild of one part (no network, no Blender): the model's
 * description is validated and clamped, the real box is placed from the
 * drawing and the scene, and components become bounded fixed primitives.
 * Run: npm test
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { normalizeStrokes } from "../shared/geometry.ts";
import { compileRecipes } from "../server/plan/compile.ts";
import { parseRealSpec, partWorldBox, realBox, realRecipes, type Box3 } from "../server/plan/real.ts";
import { defaultValues, planTransforms, resolvePart, resolvePlan, strokeMap } from "../server/plan/resolve.ts";
import { applyRealSpec, piecesOf, realUserText } from "../server/llm/real.ts";
import type { StoredObject } from "../server/store.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const fixture = (name: string) => normalizeStrokes(JSON.parse(fs.readFileSync(path.join(ROOT, "fixtures", "sketches", `${name}.json`), "utf8")).strokes).strokes;

/** The computer drawing as the planner reads it: a keyboard built as a standing bar with ten keys on its face. */
function computerObject(): StoredObject {
  const strokes = fixture("computer");
  const reply = {
    subject: "a computer monitor and keyboard",
    title: "Computer",
    view: "front",
    parts: [
      { id: "monitor", name: "Monitor", strokes: ["s1"], make: "box", depth: 0.12, color: "#333333", finish: "satin" },
      { id: "screen", name: "Screen", strokes: ["s2"], make: "flat", thickness: 0.02, z: 0.07, on: "monitor", color: "#6fbfff", finish: "glossy" },
      { id: "stand", name: "Stand", strokes: ["s3"], make: "flat", thickness: 0.14, on: "monitor", color: "#333333", finish: "satin" },
      { id: "keyboard", name: "Keyboard", strokes: ["s4"], make: "box", depth: 0.1, color: "#eeeeee", finish: "satin" },
      ...Array.from({ length: 10 }, (_, i) => ({ id: `key_${i + 1}`, name: `Key ${i + 1}`, strokes: [`s${5 + i}`], make: "box", depth: 0.05, z: 0.1, on: "keyboard", color: "#444444", finish: "matte" })),
    ],
  };
  const { plan, recipes } = compileRecipes(reply, strokes);
  return { id: "testreal01", plan, recipes, values: defaultValues(plan.params), strokes, parts: {}, structureRev: 1, rev: 1, createdAt: 0, status: "ready" } as unknown as StoredObject;
}

function boxes(obj: StoredObject): Map<string, Box3> {
  const t = planTransforms(obj.plan, obj.values);
  const sm = strokeMap(obj.strokes);
  return new Map(obj.plan.parts.map((p) => [p.id, partWorldBox(resolvePart(p, obj.values, sm, t.get(p.id)).concrete)]));
}

const keyboardSpec = {
  what: "computer keyboard",
  reference: "A keyboard is about 44 cm wide, 3 cm tall and 14 cm deep and lies flat on the desk in front of the monitor.",
  size: [44, 3, 14],
  pose: "flat",
  place: "ground_in_front",
  replaces: ["key_1", "key_2", "key_3", "key_4", "key_5", "key_6", "key_7", "key_8", "key_9", "key_10"],
  components: [
    { name: "Case", shape: "box", at: [0.5, 0.35, 0.5], size: [1, 0.7, 1], round: 0.2, color: "#d8d8d8", finish: "satin" },
    // a key "as big as the keyboard is deep": the grid must keep keys apart
    { name: "Keys", shape: "box", at: [0.5, 0.85, 0.45], size: [0.05, 0.3, 0.6], round: 0.2, grid: { count: [14, 1, 5], span: [0.9, 0, 0.7] }, color: "#333333", finish: "matte" },
  ],
};

test("the model's description is validated and clamped", () => {
  const spec = parseRealSpec(
    {
      what: "thing",
      size: [1e9, -5, "x"],
      pose: "sideways",
      place: "on the moon",
      replaces: ["ghost", "key_1"],
      components: [{ name: "Body", shape: "hexagon", at: [9, -9, 0.5], size: [0, 99, 1], grid: { count: [999, 0, 1], span: [5, 0, 0] }, color: "red", finish: "plasma" }],
    },
    new Set(["key_1"]),
  )!;
  assert.equal(spec.pose, "upright");
  assert.equal(spec.place, "as_drawn");
  assert.deepEqual(spec.replaces, ["key_1"], "only real part ids");
  const c = spec.components[0]!;
  assert.equal(c.shape, "box");
  assert.deepEqual(c.at, [1.25, -0.25, 0.5]);
  assert.deepEqual(c.size, [0.005, 1.5, 1]);
  assert.deepEqual(c.grid!.count, [60, 1, 1]);
  assert.equal(c.color, "#c9ccd1");
  assert.equal(c.finish, "satin");
  assert.ok(spec.size.every((v) => v >= 0.1 && v <= 100000));
  assert.equal(parseRealSpec({ components: [] }, new Set()), null);
});

test("a keyboard drawn as a standing bar is rebuilt lying flat on the desk in front of the monitor", () => {
  const obj = computerObject();
  const before = boxes(obj);
  assert.deepEqual(piecesOf(obj, "keyboard", before).sort(), Array.from({ length: 10 }, (_, i) => `key_${i + 1}`).sort());
  assert.ok(realUserText(obj, "keyboard", before).includes("Pieces drawn on or attached to it"));
  const spec = parseRealSpec(keyboardSpec, new Set(obj.plan.parts.map((p) => p.id)))!;
  const { built, removed } = applyRealSpec(obj, "keyboard", spec, before);
  assert.equal(removed.length, 10, "the drawn keys are folded into the real keyboard");
  assert.deepEqual(built, ["keyboard", "keyboard_keys"]);
  assert.ok(!obj.plan.parts.some((p) => p.id.startsWith("key_")));
  const after = boxes(obj);
  const kb = after.get("keyboard")!;
  const monitor = unionAll([before.get("monitor")!, before.get("stand")!, before.get("screen")!]);
  // as wide as drawn, thin, deeper than tall, on the monitor's ground, in front of it
  const drawn = before.get("keyboard")!;
  assert.ok(Math.abs(kb.x1 - kb.x0 - (drawn.x1 - drawn.x0)) < 0.05, "keeps the drawn width");
  assert.ok(kb.z1 - kb.z0 > 3 * (kb.y1 - kb.y0), "lies flat: much deeper than tall");
  assert.ok(Math.abs(kb.y0 - monitor.y0) < 0.02, "stands on the same ground as the monitor");
  assert.ok(kb.z0 > monitor.z1, "in front of the monitor");
  // keys: on top of the case, separate (a key is smaller than the spacing), bounded
  const keys = obj.plan.parts.find((p) => p.id === "keyboard_keys")!;
  assert.equal(keys.on, "keyboard");
  assert.ok(keys.shapes.length <= 10);
  assert.equal(keys.array?.mode, "linear");
  const resolved = resolvePlan(obj.plan, obj.values, obj.strokes).find((r) => r.concrete.id === "keyboard_keys")!.concrete;
  const key = resolved.shapes[0] as { size: number[]; center: number[] };
  const rows = resolved.shapes.map((s) => (s as { center: number[] }).center[2]!).sort((a, b) => a - b);
  assert.ok(key.size[2]! < rows[1]! - rows[0]!, "keys in neighbouring rows don't merge into strips");
  const keyBox = after.get("keyboard_keys")!;
  assert.ok(keyBox.y1 > kb.y1 - 0.001 && keyBox.y0 >= kb.y0, "keys sit on top of the case");
  assert.ok(keyBox.x0 >= kb.x0 - 1e-3 && keyBox.x1 <= kb.x1 + 1e-3, "keys stay within the case");
  // the person's original lines are untouched and still belong to the keyboard
  assert.deepEqual(obj.strokes, fixture("computer"));
  assert.ok(obj.recipes.find((r) => r.id === "keyboard")!.strokes.length >= 11);
});

test("a rebuilt piece replaces its drawn twin and keeps the person's colour", () => {
  const obj = computerObject();
  const before = boxes(obj);
  const spec = parseRealSpec(
    {
      what: "computer monitor",
      size: [50, 40, 18],
      pose: "upright",
      place: "as_drawn",
      replaces: ["stand"],
      components: [
        { name: "Housing", shape: "box", at: [0.5, 0.62, 0.5], size: [1, 0.76, 0.25], color: "#222222", finish: "satin" },
        { name: "Screen", shape: "box", at: [0.5, 0.63, 0.66], size: [0.9, 0.66, 0.02], color: "#101010", finish: "glossy" },
        { name: "Stand", shape: "box", at: [0.5, 0.12, 0.5], size: [0.1, 0.24, 0.1], color: "#222222", finish: "satin" },
      ],
    },
    new Set(obj.plan.parts.map((p) => p.id)),
  )!;
  const { removed } = applyRealSpec(obj, "monitor", spec, before);
  assert.ok(removed.includes("screen"), "the drawn screen is not left behind as a second screen");
  assert.ok(removed.includes("stand"));
  assert.ok(!removed.includes("keyboard"), "unrelated parts are never folded in");
  assert.equal(obj.plan.parts.find((p) => p.id === "monitor_screen")!.color, "#6fbfff", "the screen keeps the drawn screen's colour");
});

test("grids are bounded: at most 10 shapes and a 24-copy array per piece", () => {
  const spec = parseRealSpec(
    { size: [10, 10, 10], components: [{ name: "Studs", shape: "cylinder", at: [0.5, 1, 0.5], size: [0.05, 0.1, 0.05], grid: { count: [40, 1, 30], span: [1, 0, 1] } }] },
    new Set(),
  )!;
  const [rc] = realRecipes(spec, realBox(spec, { current: { x0: 0, x1: 1, y0: 0, y1: 1, z0: 0, z1: 1 }, others: [] }), { id: "brick", name: "Brick", strokes: [] }, new Set());
  assert.ok(rc!.shapes!.length <= 10);
  assert.ok(rc!.array!.count <= 24);
  // compiles like any custom part, with plain bounded numbers for Blender
  const { plan } = compileRecipes({ title: "Brick", view: "front", parts: [rc] }, []);
  const out = resolvePlan(plan, defaultValues(plan.params), [])[0]!.concrete;
  assert.ok(out.shapes.length > 0 && JSON.stringify(out).length < 20000);
});

test("a spacebar over the front row gets its own row; the case under the keys changes nothing", () => {
  const spacebar = { name: "Spacebar", shape: "box", at: [0.5, 0.85, 0.92], size: [0.5, 0.3, 0.12], color: "#333333" };
  const spec = parseRealSpec({ ...keyboardSpec, components: [...keyboardSpec.components, spacebar] }, new Set())!;
  const [, keys, space] = spec.components;
  const keyDepth = Math.min(keys!.size[2], (0.86 * keys!.grid!.span[2]) / 4); // a key is never deeper than its row pitch
  const keyFront = keys!.at[2] + keys!.grid!.span[2] / 2 + keyDepth / 2;
  const spaceBack = space!.at[2] - space!.size[2] / 2;
  assert.ok(keyFront < spaceBack, `key rows end at ${keyFront.toFixed(3)}, before the spacebar at ${spaceBack.toFixed(3)}`);
  assert.equal(keys!.grid!.count[2], 5, "the rows stay");
  assert.deepEqual(keys!.grid!.span[0], 0.9, "the columns are untouched");
  assert.deepEqual(space!.at, [0.5, 0.85, 0.92], "the spacebar stays where the model put it");
  // without the spacebar, the keys are exactly what the model said
  const plain = parseRealSpec(keyboardSpec, new Set())!.components[1]!;
  assert.deepEqual([plain.at, plain.grid!.span], [[0.5, 0.85, 0.45], [0.9, 0, 0.7]]);
  // and through the whole rebuild: the built key rows and the built spacebar don't intersect
  const obj = computerObject();
  const before = boxes(obj);
  applyRealSpec(obj, "keyboard", parseRealSpec({ ...keyboardSpec, components: [...keyboardSpec.components, spacebar] }, new Set(obj.plan.parts.map((p) => p.id)))!, before);
  const after = boxes(obj);
  const [k, sp] = [after.get("keyboard_keys")!, after.get("keyboard_spacebar")!];
  assert.ok(k.z1 < sp.z0, `built key rows end at z ${k.z1.toFixed(3)}, the spacebar starts at ${sp.z0.toFixed(3)}`);
});

function unionAll(bs: Box3[]): Box3 {
  return bs.reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1), z0: Math.min(a.z0, b.z0), z1: Math.max(a.z1, b.z1) }));
}
