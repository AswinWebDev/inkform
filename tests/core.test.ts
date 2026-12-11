/**
 * Core logic tests (no network, no Blender): expressions, plan normalisation,
 * recipe compilation, transforms and attachments, panel validation.
 * Run: npm test
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { evaluate, referencedNames } from "../shared/expr.ts";
import { envelope, normalizeStrokes, simplify, type Pt } from "../shared/geometry.ts";
import { applyTransform, computeTransforms } from "../shared/transform.ts";
import { expandLinked, familyName, paramLinks } from "../shared/links.ts";
import { compileRecipes, outlineGroups } from "../server/plan/compile.ts";
import { normalizePlan } from "../server/plan/normalize.ts";
import { defaultValues, despike, paramUsage, resolvePlan, sanitizeValues } from "../server/plan/resolve.ts";
import { checkPanel, fallbackPanel, capabilities } from "../server/llm/panel.ts";
import type { StoredObject } from "../server/store.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const fixture = (name: string) => normalizeStrokes(JSON.parse(fs.readFileSync(path.join(ROOT, "fixtures", "sketches", `${name}.json`), "utf8")).strokes).strokes;

test("expressions evaluate safely", () => {
  assert.equal(evaluate("0.12 + 0.36 * wingspan", { wingspan: 2 }), 0.84);
  assert.equal(evaluate("-90 - tilt", { tilt: 10 }), -100);
  assert.equal(evaluate("clamp(x, 0, 1)", { x: 4 }), 1);
  assert.ok(Math.abs(evaluate("sin(90)", {}) - 1) < 1e-9);
  assert.equal(evaluate(3, {}), 3);
  assert.equal(evaluate("2 ^ 3", {}), 8);
  assert.throws(() => evaluate("process.exit()", {}));
  assert.throws(() => evaluate("unknown_name", {}));
  assert.throws(() => evaluate("alert(1)", {}));
  assert.deepEqual(referencedNames("a__span * 2 + b"), ["a__span", "b"]);
  assert.deepEqual(referencedNames(0.5), []);
});

test("strokes normalise to a centred -1..1 frame with y up", () => {
  const { strokes } = normalizeStrokes([{ points: [[0, 0], [200, 0], [200, 100]] }]);
  const pts = strokes[0]!.points;
  assert.deepEqual(pts[0], [-1, 0.5]);
  assert.deepEqual(pts[1], [1, 0.5]);
  assert.deepEqual(pts[2], [1, -0.5]);
  assert.equal(strokes[0]!.id, "s1");
});

test("simplify keeps corners and envelope spans the silhouette", () => {
  const line: Pt[] = Array.from({ length: 50 }, (_, i) => [i / 49, i < 25 ? 0 : (i - 25) / 24]);
  assert.ok(simplify(line, 0.01).length <= 4);
  const rows = envelope([[[-1, -0.2], [0, 0.3], [1, -0.2], [0, -0.4], [-1, -0.2]]], "x", 10);
  assert.equal(rows.length, 10);
  for (const [, lo, hi] of rows) assert.ok(hi >= lo);
});

test("despike removes pen overshoot hairpins", () => {
  const square: Pt[] = [[0, 0], [1, 0], [1, 1], [0, 1], [0.0, 0.05], [0.0, 0.4]];
  const out = despike(square);
  assert.ok(out.length < square.length);
});

test("plan normaliser drops bad shapes but keeps the rest", () => {
  const { plan, warnings } = normalizePlan({
    title: "Thing",
    params: [{ id: "Wing Span", kind: "factor", value: 5, min: 0.5, max: 2 }],
    parts: [
      { id: "body", shapes: [{ type: "box", size: [1, 1, 1] }, { type: "nonsense" }], color: "red" },
      { id: "empty", shapes: [] },
    ],
  });
  assert.equal(plan.parts.length, 1);
  assert.equal(plan.parts[0]!.shapes.length, 1);
  assert.equal(plan.parts[0]!.color, "#c9ccd1");
  assert.equal(plan.params[0]!.id, "wing_span");
  assert.equal(plan.params[0]!.value, 2, "value clamped into range");
  assert.ok(warnings.length >= 2);
});

test("outline groups join touching strokes and keep separate ones apart", () => {
  const m = new Map<string, Pt[]>([
    ["s1", [[0, 0], [1, 0]]],
    ["s2", [[1.01, 0], [1, 1]]],
    ["s3", [[5, 5], [6, 6]]],
  ]);
  const groups = outlineGroups(["s1", "s2", "s3"], m);
  assert.equal(groups.length, 2);
});

/** A recipe reply like the planner's, for the teapot fixture. */
const teapotReply = {
  subject: "teapot",
  title: "Round Teapot",
  view: "side",
  features: [{ text: "Loop handle", parts: ["handle"] }, { text: "Ghost", parts: ["nope"] }],
  ambiguity: null,
  parts: [
    { id: "body", name: "Body", strokes: ["s1"], make: "round", color: "#c96a4a", finish: "ceramic", labels: { width: "Pot width", height: "Pot height" } },
    { id: "lid", name: "Lid", strokes: ["s2"], make: "round", on: "body", color: "#c96a4a", finish: "ceramic" },
    { id: "knob", name: "Knob", strokes: ["s3"], make: "ball", on: "lid", color: "#e0b070", finish: "glossy" },
    { id: "spout", name: "Spout", strokes: ["s4", "s5"], make: "tube", on: "body", color: "#c96a4a", finish: "ceramic" },
    { id: "handle", name: "Handle", strokes: ["s6"], make: "tube", on: "body", color: "#c96a4a", finish: "ceramic", labels: { span: "Handle thickness", tilt: "Handle size" } },
    { id: "bad", name: "Bad", strokes: ["s99"], make: "tube", color: "#000000", finish: "matte" },
  ],
};

test("recipes compile into parts with working controls", () => {
  const strokes = fixture("teapot");
  const { plan, warnings } = compileRecipes(teapotReply, strokes);
  assert.deepEqual(plan.parts.map((p) => p.id), ["body", "lid", "knob", "spout", "handle"]);
  assert.ok(warnings.some((w) => w.includes("bad")), "unknown strokes are reported");
  assert.deepEqual(plan.features.map((f) => f.parts), [["handle"], []], "features only point at real parts");
  // labels by key, and by position when the model used the wrong keys
  assert.equal(plan.params.find((p) => p.id === "body__width")!.label, "Pot width");
  assert.equal(plan.params.find((p) => p.id === "handle__thickness")!.label, "Handle thickness");
  // two parallel strokes become a tapered tube
  const spout = plan.parts.find((p) => p.id === "spout")!.shapes[0] as { type: string; radius: string; radiusEnd: string };
  assert.equal(spout.type, "tube");
  assert.notEqual(spout.radius, spout.radiusEnd);
  // every parameter is used by at least one part (no dead controls)
  const usage = paramUsage(plan);
  for (const p of plan.params) assert.ok(usage.affects.has(p.id), `${p.id} is used`);
  assert.ok(usage.transformOnly.has("body__height"));
  assert.ok(!usage.transformOnly.has("handle__thickness"), "thickness rebuilds geometry");
  // the body's height control moves the attached lid and knob too
  assert.ok(usage.affects.get("body__height")!.has("lid"));
  assert.ok(usage.affects.get("body__height")!.has("knob"));
});

test("resolved parts are plain bounded numbers for Blender", () => {
  const strokes = fixture("teapot");
  const { plan } = compileRecipes(teapotReply, strokes);
  const values = sanitizeValues(plan.params, { ...defaultValues(plan.params), handle__thickness: 99, body__height: 1.3 });
  assert.equal(values.handle__thickness, 3, "clamped to max");
  const resolved = resolvePlan(plan, values, strokes);
  for (const r of resolved) {
    assert.deepEqual(r.errors, []);
    const json = JSON.stringify(r.concrete);
    assert.ok(!/__/.test(json.replace(/"id":"[^"]*"/g, "")), `no unresolved expressions in ${r.concrete.id}`);
  }
  const lid = resolved.find((r) => r.concrete.id === "lid")!.concrete;
  assert.ok(lid.move![1] > 0, "lid rises with a taller body");
});

test("attachments carry children with their parent", () => {
  const parts = [
    { id: "body", pivot: [0, 0, 0], scale: ["len", 1, 1] },
    { id: "fin", on: "body", pivot: [-1, 0.2, 0] },
    { id: "flag", on: "fin", pivot: [-1, 0.5, 0] },
  ];
  const t = computeTransforms(parts, { len: 2 });
  assert.deepEqual(t.get("fin")!.move, [-1, 0, 0]);
  assert.deepEqual(t.get("flag")!.move, [-1, 0, 0]);
  assert.deepEqual(applyTransform(t.get("body")!, [1, 0, 0]), [2, 0, 0]);
  const loop = computeTransforms([{ id: "a", on: "b" }, { id: "b", on: "a" }], {});
  assert.ok(loop.get("a") && loop.get("b"), "cycles do not hang");
});

test("generated panels are validated against real parameters", () => {
  const strokes = fixture("teapot");
  const { plan, recipes } = compileRecipes(teapotReply, strokes);
  const obj = { id: "testobj01", plan, recipes, values: defaultValues(plan.params), strokes, structureRev: 1 } as unknown as StoredObject;
  const caps = capabilities(obj, ["handle"]);
  assert.deepEqual(caps.params.map((p) => p.id).sort(), ["handle__length", "handle__size", "handle__thickness"]);
  const good = `root = Panel("Handle", "Loop handle", [s])\ns = Section("Shape", [a])\na = Slider("handle__thickness", "Thickness")`;
  assert.equal(checkPanel(good, caps).ok, true);
  const dead = `root = Panel("Handle", "Loop handle", [s])\ns = Section("Shape", [a])\na = Slider("handle__made_up", "Thickness")`;
  const res = checkPanel(dead, caps);
  assert.equal(res.ok, false, "a panel whose only control is unknown is rejected");
  assert.ok(res.problems.some((p) => p.includes("handle__made_up")));
  const fallback = fallbackPanel(obj, caps);
  const fb = checkPanel(fallback, caps);
  assert.equal(fb.ok, true, `fallback is valid: ${fb.problems.join("; ")}`);
  assert.equal(fb.bound, caps.params.length);
});

test("repeated parts share their controls", () => {
  const parts = [
    { id: "top", name: "Table top" },
    { id: "leg_fl", name: "Front left leg", on: "top" },
    { id: "leg_fr", name: "Front right leg", on: "top" },
    { id: "leg_3", name: "Middle Right Leg", on: "top" },
    { id: "leg_4", name: "Back legs", on: "top" },
    { id: "eye", name: "Left eye", on: "head" },
  ];
  const ids = ["top__width", "leg_fl__length", "leg_fr__length", "leg_3__length", "leg_4__length", "leg_fl__thickness", "eye__size"];
  const links = paramLinks(parts, ids);
  assert.deepEqual(links.get("leg_fl__length")?.sort(), ["leg_3__length", "leg_4__length", "leg_fr__length"]);
  assert.equal(links.has("leg_fl__thickness"), false, "a control only one leg has stays its own");
  assert.equal(links.has("top__width"), false);
  const out = expandLinked({ leg_3__length: 1.5 }, links);
  assert.equal(out.leg_fl__length, 1.5);
  assert.equal(out.leg_4__length, 1.5);
  assert.equal(familyName("Front-Left Wheel 2"), "wheel");
});

test("every fixture compiles with a plausible reply", () => {
  for (const name of ["plane", "lamp", "fish", "rocket"]) {
    const strokes = fixture(name);
    const reply = { title: name, view: "side", parts: strokes.map((s, i) => ({ id: `p${i}`, name: `P${i}`, strokes: [s.id], make: i === 0 ? "body" : "puff", color: "#888888", finish: "satin" })) };
    const { plan } = compileRecipes(reply, strokes);
    const resolved = resolvePlan(plan, defaultValues(plan.params), strokes);
    assert.equal(resolved.length, strokes.length, name);
    for (const r of resolved) assert.ok(r.concrete.shapes.length > 0, `${name}/${r.concrete.id} has geometry`);
  }
});
