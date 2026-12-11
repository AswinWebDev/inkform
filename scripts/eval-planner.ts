/**
 * Planner evaluation: every fixture sketch -> plan -> Blender render, written
 * to an HTML contact sheet (sketch beside 3D render, with timings and parts).
 * Usage: npx tsx scripts/eval-planner.ts <model> [thinking] [fixture ...]
 * Open data/eval/<tag>/index.html (served at /assets/eval/... is not needed; open the file).
 */
import fs from "node:fs";
import path from "node:path";
import { blender, shutdownBlender } from "../server/blender/pool.ts";
import { ROOT } from "../server/env.ts";
import { planSketch } from "../server/llm/planner.ts";
import { defaultValues, resolvePlan } from "../server/plan/resolve.ts";
import { normalizeStrokes } from "../shared/geometry.ts";
import type { Plan } from "../shared/plan.ts";
import type { Recipe } from "../shared/recipe.ts";

const model = process.argv[2] ?? "deepseek-v4-1-flash";
const thinking = (process.argv[3] ?? "off") as "off" | "low" | "medium";
const only = process.argv.slice(4);
const dir = path.join(ROOT, "fixtures", "sketches");
const names = (only.length ? only : fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(".json", ""))).sort();
const tag = `${model}-${thinking}`;
const out = path.join(ROOT, "data", "eval", tag);
fs.mkdirSync(out, { recursive: true });

interface Row {
  name: string;
  ok: boolean;
  ms: number;
  firstPartMs: number;
  title: string;
  subject: string;
  features: string[];
  parts: string[];
  error?: string;
  tokens?: number;
}

const pool = blender();
await pool.ready();

async function run(name: string): Promise<Row> {
  const fx = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8"));
  const { strokes } = normalizeStrokes(fx.strokes);
  const t0 = performance.now();
  let plan: Plan | null = null;
  let recipes: Recipe[] = [];
  let firstPartMs = 0;
  let tokens = 0;
  try {
    await planSketch({
      strokes,
      model,
      thinking,
      onEvent: (e) => {
        if (e.type === "part" && !firstPartMs) firstPartMs = Math.round(performance.now() - t0);
        if (e.type === "done") {
          plan = e.plan;
          recipes = e.recipes;
          tokens = e.usage.completionTokens;
        }
      },
    });
    const p = plan as Plan | null;
    if (!p) throw new Error("no plan");
    const ms = Math.round(performance.now() - t0);
    const resolved = resolvePlan(p, defaultValues(p.params), strokes);
    await pool.run({
      cmd: "build_object",
      parts: resolved.map((r) => r.concrete),
      renders: [
        { name: "three_quarter", path: path.join(out, `${name}-3q.png`) },
        { name: "front", path: path.join(out, `${name}-front.png`) },
      ],
      renderSize: 420,
    });
    fs.writeFileSync(path.join(out, `${name}.plan.json`), JSON.stringify({ plan: p, recipes }, null, 1));
    return {
      name,
      ok: true,
      ms,
      firstPartMs,
      tokens,
      title: p.title,
      subject: p.subject,
      features: p.features.map((f) => f.text),
      parts: recipes.map((r) => `${r.id}=${r.make}(${r.strokes.join(",")})${r.mirror ? "·m" + r.mirror : ""}${r.on ? "→" + r.on : ""}`),
    };
  } catch (err) {
    return { name, ok: false, ms: Math.round(performance.now() - t0), firstPartMs, title: "", subject: "", features: [], parts: [], error: (err as Error).message };
  }
}

const rows: Row[] = [];
const queue = [...names];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const n = queue.shift()!;
      const r = await run(n);
      rows.push(r);
      console.log(`${r.ok ? "ok " : "ERR"} ${n.padEnd(8)} ${String(r.ms).padStart(6)}ms  ${r.title} | ${r.parts.join("  ")}${r.error ? " | " + r.error : ""}`);
    }
  }),
);
shutdownBlender();
rows.sort((a, b) => a.name.localeCompare(b.name));
const sketchUrl = (n: string) => path.relative(out, path.join(dir, `${n}.png`));
const html = `<!doctype html><meta charset=utf-8><title>${tag}</title>
<style>body{font:14px system-ui;background:#f3eee4;margin:20px}h1{font-size:18px}.row{display:grid;grid-template-columns:220px 220px 220px 1fr;gap:12px;background:#fff;border-radius:12px;padding:10px;margin:10px 0;align-items:start}img{width:220px;border-radius:8px;background:#fff;border:1px solid #ddd}.t{font-weight:700}.m{color:#888}.p{font-family:ui-monospace,monospace;font-size:12px;white-space:pre-wrap}</style>
<h1>${tag} — ${rows.filter((r) => r.ok).length}/${rows.length} ok · median ${median(rows.map((r) => r.ms))} ms</h1>
${rows
  .map(
    (r) => `<div class=row><img src="${sketchUrl(r.name)}"><img src="${r.name}-front.png"><img src="${r.name}-3q.png"><div><div class=t>${r.name}: ${r.title}</div><div class=m>${r.subject} · ${r.ms} ms (first part ${r.firstPartMs} ms, ${r.tokens} tok)</div><div>${r.features.join(" · ")}</div><div class=p>${r.parts.join("\n")}${r.error ?? ""}</div></div></div>`,
  )
  .join("\n")}`;
fs.writeFileSync(path.join(out, "index.html"), html);
console.log(`\n${rows.filter((r) => r.ok).length}/${rows.length} ok, median ${median(rows.map((r) => r.ms))} ms -> ${path.join(out, "index.html")}`);

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}
