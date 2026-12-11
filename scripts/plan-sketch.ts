/**
 * End-to-end check without the browser:
 *   fixture strokes -> vision model plan (streamed) -> Blender -> GLB + renders
 * Usage: npx tsx scripts/plan-sketch.ts <fixture> [model]
 */
import fs from "node:fs";
import path from "node:path";
import { blender, shutdownBlender } from "../server/blender/pool.ts";
import { ROOT } from "../server/env.ts";
import { planSketch } from "../server/llm/planner.ts";
import { defaultValues, paramUsage, resolvePlan } from "../server/plan/resolve.ts";
import { normalizeStrokes } from "../shared/geometry.ts";
import type { Plan } from "../shared/plan.ts";

const name = process.argv[2] ?? "plane";
const model = process.argv[3];
const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, "fixtures", "sketches", `${name}.json`), "utf8"));
const { strokes } = normalizeStrokes(fixture.strokes);
const thinking = (process.argv[4] ?? "off") as "off" | "low" | "medium" | "high";
const tag = `${name}-${model ?? "default"}-${thinking}`;
const out = path.join(ROOT, "data", "plans", tag);
fs.mkdirSync(out, { recursive: true });

const pool = blender();
const t0 = performance.now();
const ms = () => Math.round(performance.now() - t0);
let plan: Plan | null = null;
let firstPart = 0;
let usedModel = "";
try {
  await pool.ready();
  await planSketch({
    strokes,
    model,
    thinking,
    onEvent: (e) => {
      if (e.type === "thinking") return;
      if (e.type === "header") console.log(`[${ms()}ms] header: ${e.title} (${e.subject}, ${e.view}) features: ${e.features.map((f) => f.text).join(" | ")}`);
      if (e.type === "part") {
        if (!firstPart) firstPart = ms();
        console.log(`[${ms()}ms] part ${e.index}: ${e.part.id} = ${e.recipe.make}(${e.recipe.strokes.join(",")})${e.recipe.mirror ? " mirror " + e.recipe.mirror : ""}${e.recipe.on ? " on " + e.recipe.on : ""} ${e.recipe.color} ${e.recipe.finish} labels ${JSON.stringify(e.recipe.labels)}`);
      }
      if (e.type === "done") {
        plan = e.plan;
        usedModel = e.model;
        console.log(`[${ms()}ms] done in ${e.ms}ms with ${e.model}; usage ${JSON.stringify(e.usage)}; warnings: ${e.warnings.join("; ") || "none"}`);
      }
    },
  });
  if (!plan) throw new Error("no plan");
  const p: Plan = plan;
  fs.writeFileSync(path.join(out, "plan.json"), JSON.stringify(p, null, 2));
  const values = defaultValues(p.params);
  const resolved = resolvePlan(p, values, strokes);
  for (const r of resolved) if (r.errors.length) console.log(`  resolve ${r.concrete.id}: ${r.errors.join("; ")}`);
  const usage = paramUsage(p);
  for (const prm of p.params) {
    const parts = [...(usage.affects.get(prm.id) ?? [])];
    console.log(`  param ${prm.id} (${prm.kind} ${prm.min}..${prm.max}) -> ${parts.join(", ") || "UNUSED"}${usage.transformOnly.has(prm.id) ? " [instant]" : ""}`);
  }
  const res = await pool.run({
    cmd: "build_object",
    parts: resolved.map((r) => r.concrete),
    glb: path.join(out, "model.glb"),
    renders: [
      { name: "front", path: path.join(out, "front.png") },
      { name: "three_quarter", path: path.join(out, "3q.png") },
    ],
    renderSize: 512,
  });
  const stats = res.stats as { id: string; errors: string[]; faces: number }[];
  for (const s of stats) if (s.errors.length) console.log(`  blender ${s.id}: ${s.errors.join("; ")}`);
  console.log(`[${ms()}ms] built ${stats.length} parts (${stats.reduce((n, s) => n + s.faces, 0)} faces) with ${usedModel}; first part at ${firstPart}ms -> ${out}`);
} finally {
  shutdownBlender();
}
