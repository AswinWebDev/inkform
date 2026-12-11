/**
 * Rebuilds a finished evaluation with the current compiler and Blender, without
 * calling the model: the same readings (recipes) of the same sketches, new geometry.
 * Useful to tune stroke clean-up, layout and the Blender build, and to compare
 * "Clean" with "Hand-drawn" side by side.
 * Usage: npx tsx scripts/rebuild-eval.ts <source tag> [out tag] [--hand] [fixture ...]
 *   e.g. npx tsx scripts/rebuild-eval.ts deepseek-v4-1-flash-off rebuilt
 */
import fs from "node:fs";
import path from "node:path";
import { blender, shutdownBlender } from "../server/blender/pool.ts";
import { ROOT } from "../server/env.ts";
import { compileRecipes } from "../server/plan/compile.ts";
import { defaultValues, resolvePlan } from "../server/plan/resolve.ts";
import { normalizeStrokes } from "../shared/geometry.ts";
import type { Plan } from "../shared/plan.ts";
import type { Recipe } from "../shared/recipe.ts";

const args = process.argv.slice(2);
const hand = args.includes("--hand");
const [source, outTag, ...only] = args.filter((a) => a !== "--hand");
if (!source) {
  console.error("usage: npx tsx scripts/rebuild-eval.ts <source tag> [out tag] [--hand] [fixture ...]");
  process.exit(1);
}
const srcDir = path.join(ROOT, "data", "eval", source);
const tag = outTag ?? `${source}-rebuilt${hand ? "-hand" : ""}`;
const out = path.join(ROOT, "data", "eval", tag);
fs.mkdirSync(out, { recursive: true });
const sketches = path.join(ROOT, "fixtures", "sketches");
const names = (only.length ? only : fs.readdirSync(srcDir).filter((f) => f.endsWith(".plan.json")).map((f) => f.replace(".plan.json", ""))).sort();

const pool = blender();
await pool.ready();
const rows: { name: string; title: string; parts: string[]; warnings: string[]; ms: number }[] = [];
for (const name of names) {
  const t0 = performance.now();
  const saved = JSON.parse(fs.readFileSync(path.join(srcDir, `${name}.plan.json`), "utf8")) as { plan: Plan; recipes: Recipe[] };
  const { strokes } = normalizeStrokes(JSON.parse(fs.readFileSync(path.join(sketches, `${name}.json`), "utf8")).strokes);
  const { plan, recipes, warnings } = compileRecipes({ ...saved.plan, parts: saved.recipes }, strokes, { clean: !hand });
  const resolved = resolvePlan(plan, defaultValues(plan.params), strokes);
  await pool.run({
    cmd: "build_object",
    parts: resolved.map((r) => r.concrete),
    renders: [
      { name: "three_quarter", path: path.join(out, `${name}-3q.png`) },
      { name: "front", path: path.join(out, `${name}-front.png`) },
    ],
    renderSize: 420,
  });
  fs.writeFileSync(path.join(out, `${name}.plan.json`), JSON.stringify({ plan, recipes }, null, 1));
  const parts = recipes.map(
    (r) => `${r.id}=${r.make}(${r.strokes.join(",")})${r.mirror ? "·m" + r.mirror : ""}${r.z ? ` z${r.z}` : ""}${r.on ? "→" + r.on : ""}${r.fit ? " fit" : ""}`,
  );
  rows.push({ name, title: plan.title, parts, warnings, ms: Math.round(performance.now() - t0) });
  console.log(`${name.padEnd(8)} ${parts.join("  ")}${warnings.length ? " | " + warnings.join("; ") : ""}`);
}
shutdownBlender();
const rel = (p: string) => path.relative(out, p);
const html = `<!doctype html><meta charset=utf-8><title>${tag}</title>
<style>body{font:14px system-ui;background:#f3eee4;margin:20px}h1{font-size:18px}.row{display:grid;grid-template-columns:220px 220px 220px 1fr;gap:12px;background:#fff;border-radius:12px;padding:10px;margin:10px 0;align-items:start}img{width:220px;border-radius:8px;background:#fff;border:1px solid #ddd}.t{font-weight:700}.p{font-family:ui-monospace,monospace;font-size:12px;white-space:pre-wrap}</style>
<h1>${tag} — rebuilt from ${source} (${hand ? "hand-drawn" : "clean"})</h1>
${rows
  .map(
    (r) =>
      `<div class=row><img src="${rel(path.join(sketches, `${r.name}.png`))}"><img src="${r.name}-front.png"><img src="${r.name}-3q.png"><div><div class=t>${r.name}: ${r.title}</div><div class=p>${r.parts.join("\n")}${r.warnings.length ? "\n" + r.warnings.join("\n") : ""}</div></div></div>`,
  )
  .join("\n")}`;
fs.writeFileSync(path.join(out, "index.html"), html);
console.log(`\n${rows.length} rebuilt -> ${path.join(out, "index.html")}`);
