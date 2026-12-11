/**
 * Telling an edit ("add wheels") from a correction of what was drawn ("it's a fan").
 * Run: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { identityOf } from "../src/state/identity.ts";
import { repaintLook, type ObjectLook } from "../shared/look.ts";

test("corrections of what the drawing is are recognised", () => {
  const cases: [string, string][] = [
    ["it's a fan", "a fan"],
    ["its a fan", "a fan"],
    ["It is a ceiling fan.", "a ceiling fan"],
    ["this is a desk fan", "a desk fan"],
    ["no, it's actually a windmill!", "a windmill"],
    ["not a propeller, a fan", "a fan"],
    ["not a propeller, it's a fan", "a fan"],
    ["I drew a dog", "a dog"],
    ["make it a lamp", "a lamp"],
    ["it should be an owl", "an owl"],
  ];
  for (const [text, what] of cases) assert.equal(identityOf(text), what, text);
});

test("ordinary edits are left to the edit model", () => {
  for (const text of [
    "add a fan",
    "add wheels",
    "make it a bit bigger",
    "make it a different colour",
    "it's a little crooked",
    "it's the wrong one",
    "make the blades longer",
    "a hat",
    "it's too small",
  ])
    assert.equal(identityOf(text), null, text);
});

test("painting a part while a look is on repaints the look too (and undo restores it)", () => {
  const look: ObjectLook = {
    motion: "none",
    parts: {
      blade: { surface: "bevel", material: "painted_metal", color: "#c9ced6", motion: { kind: "spin", axis: "z", speed: 1, amount: 1 } },
      hub: { surface: "smooth", material: "brushed_metal", color: "#8a8f98", motion: { kind: "spin", axis: "z", speed: 1, amount: 1 } },
    },
  };
  const red = repaintLook(look, ["blade"], { color: "#B8452F" });
  assert.equal(red.parts.blade!.color, "#b8452f");
  assert.equal(red.parts.blade!.material, "painted_metal", "a colour alone keeps the material");
  assert.equal(red.parts.hub!.color, "#8a8f98", "other parts untouched");
  assert.equal(look.parts.blade!.color, "#c9ced6", "the original look is not mutated");
  assert.equal(repaintLook(look, ["blade"], { finish: "chrome" }).parts.blade!.material, "chrome");
  assert.equal(repaintLook(red, ["blade"], { color: "#c9ced6", material: "painted_metal" }).parts.blade!.color, "#c9ced6");
  assert.equal(repaintLook(look, ["blade"], { material: "not-a-material" }).parts.blade!.material, "painted_metal");
  assert.equal(repaintLook(null, ["blade"], { color: "#ffffff" }), null, "no look: nothing to repaint");
});
