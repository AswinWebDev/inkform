/**
 * Recognition bake-off: how well and how fast does each Venice model read the
 * fixture drawings? Usage: npx tsx scripts/vision-bakeoff.ts model1 model2 ...
 */
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../server/env.ts";
import { chat } from "../server/llm/venice.ts";
import { normalizeStrokes } from "../shared/geometry.ts";
import { renderSketch } from "../server/sketch/raster.ts";

const models = process.argv.slice(2);
const names = ["plane", "teapot", "lamp"];
const prompt =
  "This is a quick hand drawing. In one line: what object is it, which view (side/front/top), and list its distinct drawn parts with counts.";

for (const model of models) {
  for (const name of names) {
    const fx = JSON.parse(fs.readFileSync(path.join(ROOT, "fixtures", "sketches", `${name}.json`), "utf8"));
    const png = renderSketch(normalizeStrokes(fx.strokes).strokes, { size: 640 });
    const t0 = performance.now();
    try {
      const res = await chat({
        model,
        max_tokens: 3000,
        reasoning_effort: "low",
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
              { type: "text", text: prompt },
            ],
          },
        ],
      });
      const text = (res.choices[0]?.message?.content ?? "").replace(/\s+/g, " ").trim();
      const u = res.usage as { completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
      console.log(`${model} | ${name} | ${Math.round(performance.now() - t0)}ms | out ${u?.completion_tokens} (reason ${u?.completion_tokens_details?.reasoning_tokens ?? "?"}) | ${text.slice(0, 220)}`);
    } catch (e) {
      console.log(`${model} | ${name} | ERROR ${(e as Error).message.slice(0, 160)}`);
    }
  }
}
