/**
 * Parts that spin together (shared/rotor.ts): a fan's blades turn about the hub.
 * Run: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PartMotion } from "../shared/look.ts";
import { spinRotors, type RotorPart } from "../shared/rotor.ts";

const spin = (axis: PartMotion["axis"] = "z", speed = 1): PartMotion => ({ kind: "spin", axis, speed, amount: 1 });
const none: PartMotion = { kind: "none", axis: "z", speed: 1, amount: 1 };
const part = (id: string, lo: number[], hi: number[], motion: PartMotion, on?: string): RotorPart => ({ id, lo: lo as RotorPart["lo"], hi: hi as RotorPart["hi"], motion, on });

// a hub at the origin and three blades reaching out from it (front view, spinning about z)
const hub = part("hub", [-0.15, -0.15, -0.1], [0.15, 0.15, 0.1], spin());
const blades = [
  part("blade_up", [-0.1, 0.12, -0.02], [0.1, 1, 0.02], spin()),
  part("blade_left", [-0.9, -0.6, -0.02], [-0.1, -0.05, 0.02], spin()),
  part("blade_right", [0.1, -0.6, -0.02], [0.9, -0.05, 0.02], spin()),
];

test("a hub and its blades spin as one, about the hub's centre", () => {
  const r = spinRotors([hub, ...blades]);
  for (const id of ["hub", "blade_up", "blade_left", "blade_right"]) {
    assert.equal(r.get(id)?.hub, "hub", id);
    assert.deepEqual(r.get(id)!.centre.map((v) => Math.round(v * 1000) / 1000), [0, 0, 0]);
  }
});

test("blades on a hub that doesn't move still turn about it, and the hub turns with them", () => {
  const r = spinRotors([{ ...hub, motion: none }, ...blades]);
  assert.equal(r.get("blade_left")?.hub, "hub");
  assert.equal(r.get("hub")?.hub, "hub", "the hub joins the rotor");
  assert.equal(r.get("hub")!.motion.kind, "spin");
});

test("blades attached with 'on' share the hub's speed; a tip cap comes along; the stand stays", () => {
  const parts = [
    { ...hub, motion: spin("z", 2) },
    ...blades.map((b) => ({ ...b, on: "hub" })),
    part("tip_cap", [0.85, -0.6, -0.03], [0.95, -0.5, 0.03], none, "blade_right"),
    part("stand", [-0.08, -1.6, -0.4], [0.08, -0.1, -0.2], none),
  ];
  const r = spinRotors(parts);
  assert.equal(r.get("blade_up")!.motion.speed, 2);
  assert.ok(r.has("tip_cap"));
  assert.ok(!r.has("stand"), "the stand touches the hub but is bigger and doesn't spin");
});

test("a car's wheels each spin on their own; the body never spins", () => {
  const body = part("body", [-2, 0.3, -0.8], [2, 1.2, 0.8], none);
  const wheels = [
    part("front_wheel", [1, 0, 0.6], [1.6, 0.6, 0.8], spin("z")),
    part("rear_wheel", [-1.6, 0, 0.6], [-1, 0.6, 0.8], spin("z")),
  ];
  const r = spinRotors([body, ...wheels]);
  assert.equal(r.size, 0, "single wheels keep their own centre; the much bigger body is no hub");
});

test("the rotor turns about its thinnest side unless the person picked the axis", () => {
  // the model said "y" (a ceiling fan) but the blades face the viewer: z
  const ys = [hub, ...blades].map((p) => ({ ...p, motion: spin("y") }));
  assert.equal(spinRotors(ys).get("hub")!.motion.axis, "z");
  assert.equal(spinRotors(ys.map((p) => ({ ...p, fixedAxis: true }))).get("hub")!.motion.axis, "y", "the person's choice wins");
  // a plane's propeller seen from the side: thin in x and z alike, so the model's x stays
  const side = [
    part("spinner", [-0.05, -0.08, -0.08], [0.05, 0.08, 0.08], spin("x")),
    part("blade_up", [-0.03, 0.06, -0.06], [0.03, 0.7, 0.06], spin("x")),
    part("blade_down", [-0.03, -0.7, -0.06], [0.03, -0.06, 0.06], spin("x")),
  ];
  assert.equal(spinRotors(side).get("spinner")!.motion.axis, "x");
});

test("different axes don't join", () => {
  const r = spinRotors([hub, { ...blades[0]!, motion: spin("y") }]);
  assert.equal(r.size, 0);
});
