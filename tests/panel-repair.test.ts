import assert from "node:assert/strict";
import { test } from "node:test";
import { balanceLine, repairPanel } from "../server/llm/panel-repair.ts";

const names = new Map([
  ["leg_mid_left", "Middle Left Leg"],
  ["top", "Tabletop"],
]);

test("a chip missing its closing bracket keeps its action", () => {
  const broken = `adds = Chips("Add to it", [Chip("Inner glow", @Remix("Add a small core")), Chip("Second flame", @Remix("Add a second flame beside it")])`;
  const fixed = balanceLine(broken);
  assert.equal(fixed, `adds = Chips("Add to it", [Chip("Inner glow", @Remix("Add a small core")), Chip("Second flame", @Remix("Add a second flame beside it"))])`);
});

test("a paint list missing its closing bracket is closed", () => {
  assert.equal(balanceLine(`paint = Paint("Pad", [Swatch("#a86b32", "Oak"), Swatch("#6b4423", "Walnut")]`), `paint = Paint("Pad", [Swatch("#a86b32", "Oak"), Swatch("#6b4423", "Walnut")])`);
});

test("brackets inside strings are left alone", () => {
  const line = `n = Note("Use (carefully) [sometimes]")`;
  assert.equal(balanceLine(line), line);
});

test("three-argument chips keep label and action; @Select chips say Edit", () => {
  const program = [
    `root = Panel("Leg", "A leg", [t])`,
    `t = Section("Try", [c])`,
    `c = Chips("Presets", [Chip("Wheels", "Adds landing wheels", @Remix("Add two wheels")), Chip("Match middle leg", @Select("leg_mid_left")), Chip("Nothing here")])`,
  ].join("\n");
  const out = repairPanel(program, names);
  assert.ok(out.includes(`Chip("Wheels", @Remix("Add two wheels"))`), out);
  assert.ok(out.includes(`Chip("Edit middle left leg", @Select("leg_mid_left"))`), out);
  assert.ok(!out.includes("Nothing here"), "a chip without an action is removed");
  assert.ok(!/,\s*\]/.test(out), "no dangling comma");
});

test("a dead chip statement is removed with its references", () => {
  const program = [`root = Panel("A", "b", [s])`, `s = Section("Try", [row])`, `row = Chips("One tap", [a, b])`, `a = Chip("Go", @Select("top"))`, `b = Chip("Dead")`].join("\n");
  const out = repairPanel(program, names);
  assert.ok(!out.includes(`b = Chip`), out);
  assert.ok(out.includes(`Chips("One tap", [a])`), out);
  assert.ok(out.includes(`Chip("Edit tabletop", @Select("top"))`), out);
});

test("inline swatches are wrapped into a list", () => {
  const out = repairPanel(`paint = Paint("Colour", Swatch("#ffffff", "White"), Swatch("#000000", "Black"))`, names);
  assert.equal(out, `paint = Paint("Colour", [Swatch("#ffffff", "White"), Swatch("#000000", "Black")])`);
});
