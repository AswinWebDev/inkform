/**
 * Remix: a one-tap generative edit ("Add a propeller", "Make the handle
 * droop"). The model answers in the same recipe format as the planner; new
 * and replaced parts are compiled, merged into the plan and built in Blender.
 */
import type { ObjectManifest, PartManifest } from "../../shared/plan.ts";
import { env } from "../env.ts";
import { buildPart, friendlyError } from "../pipeline.ts";
import { compileRecipe, newBBoxCache } from "../plan/compile.ts";
import { round } from "../../shared/geometry.ts";
import { renderSketch } from "../sketch/raster.ts";
import { manifest, save, type StoredObject } from "../store.ts";
import { extractJson } from "./json.ts";
import { invalidatePanels, prewarmPanels } from "./panel.ts";
import { imagePart } from "./planner.ts";
import { CUSTOM_SHAPES } from "./prompts.ts";
import { chat } from "./venice.ts";

export type RemixEvent =
  | { type: "status"; message: string }
  | { type: "remove"; ids: string[] }
  | { type: "part"; part: PartManifest; params: ObjectManifest["params"]; values: Record<string, number> }
  | { type: "done"; summary: string; manifest: ObjectManifest }
  | { type: "error"; message: string };

const REMIX_SYSTEM = `You edit a 3D model that was built from a person's hand drawing.
Each part is a recipe: which strokes it is drawn with and how it is built ("make"). You get the current
recipes with each part's drawn bounding box, the drawing, the selected part(s) and an instruction.
Make the smallest change that fulfils the instruction, keeping the person's drawing intact.

- To ADD geometry that was not drawn, add a part with "make":"custom", "strokes":[] and "shapes" written in
  drawing coordinates so it attaches to the right place (use the bounding boxes). Set "on" to the part it attaches to.
- To RESHAPE a drawn part, return the same id with a changed recipe (it may keep its strokes).
- To REMOVE a part, list its id in "remove".
- Give new parts a clear "name", a colour and finish that fit the object, and "labels" for their controls.
FRAME: X right, Y up, Z toward the viewer; drawing units (longest side of the drawing spans -1..1).
A part's depth extent is roughly ±(its drawn height × 0.45) around its z unless stated.
${CUSTOM_SHAPES}

Recipe fields: {"id","name","role","strokes":[...],"make":"body|round|flat|puff|fold|tube|disc|ball|box|custom",
"axis","depth","thickness","z","hinge","mirror":"z|x","on","anchor","color","finish","labels","shapes"}

Reply with JSON only: {"summary":"max 8 words","parts":[...],"remove":[]}`;

function recipesContext(obj: StoredObject): string {
  const bboxes = newBBoxCache();
  obj.recipes.forEach((r, i) => compileRecipe(r, i, obj.strokes, bboxes, () => {}));
  return obj.recipes
    .map((r) => {
      const b = bboxes.get(r.id);
      const box = b ? ` drawn x ${round(b.x0, 2)}..${round(b.x1, 2)}, y ${round(b.y0, 2)}..${round(b.y1, 2)}` : "";
      const { labels: _l, ...rest } = r;
      return `${JSON.stringify(rest)}${box}`;
    })
    .join("\n");
}

export async function remix(obj: StoredObject, instruction: string, partIds: string[], emit: (e: RemixEvent) => void): Promise<void> {
  emit({ type: "status", message: "Thinking it through" });
  const selected = partIds.filter((id) => obj.plan.parts.some((p) => p.id === id));
  const user = [
    `Object: "${obj.plan.title}" (${obj.plan.subject}), ${obj.plan.view} view.`,
    `Selected: ${selected.length ? selected.join(", ") : "the whole object"}`,
    `Instruction: ${instruction}`,
    "Current recipes:",
    recipesContext(obj),
  ].join("\n");
  const call = async (model: string) =>
    chat({
      model,
      max_tokens: 6000,
      temperature: 0.3,
      venice_parameters: { disable_thinking: true },
      messages: [
        { role: "system", content: REMIX_SYSTEM },
        { role: "user", content: [imagePart(renderSketch(obj.strokes, { size: 512 })), { type: "text", text: user }] },
      ],
    });
  let res;
  try {
    res = await call(env.modelPlanner);
  } catch (err) {
    console.warn(`[remix] ${env.modelPlanner} failed (${(err as Error).message}); trying ${env.modelFallback}`);
    res = await call(env.modelFallback);
  }
  const raw = extractJson(res.choices[0]?.message?.content ?? "") as { summary?: string; parts?: unknown[]; remove?: unknown[] };
  emit({ type: "status", message: "Building in Blender" });

  // remove
  const removeIds = (Array.isArray(raw.remove) ? raw.remove.map(String) : []).filter((id) => obj.plan.parts.some((p) => p.id === id));
  if (removeIds.length) {
    for (const id of removeIds) {
      const gone = obj.plan.parts.find((p) => p.id === id);
      obj.plan.parts = obj.plan.parts.filter((p) => p.id !== id);
      obj.recipes = obj.recipes.filter((r) => r.id !== id);
      obj.plan.params = obj.plan.params.filter((p) => !p.id.startsWith(`${id}__`));
      delete obj.parts[id];
      for (const p of obj.plan.parts) if (p.on === id) p.on = gone?.on;
    }
    emit({ type: "remove", ids: removeIds });
  }

  // add / replace
  const bboxes = newBBoxCache(obj.plan.view);
  obj.recipes.forEach((r, i) => compileRecipe(r, i, obj.strokes, bboxes, () => {}));
  const warnings: string[] = [];
  const changed: string[] = [];
  for (const [i, rp] of (Array.isArray(raw.parts) ? raw.parts : []).slice(0, 8).entries()) {
    const out = compileRecipe(rp, obj.recipes.length + i, obj.strokes, bboxes, (m) => warnings.push(m));
    if (!out) continue;
    const { part, params, recipe } = out;
    if (part.on && !obj.plan.parts.some((p) => p.id === part.on)) part.on = undefined;
    const existing = obj.plan.parts.findIndex((p) => p.id === part.id);
    if (existing >= 0) {
      obj.plan.parts[existing] = part;
      obj.recipes = obj.recipes.map((r) => (r.id === recipe.id ? recipe : r));
      obj.plan.params = obj.plan.params.filter((p) => !p.id.startsWith(`${part.id}__`));
    } else {
      obj.plan.parts.push(part);
      obj.recipes.push(recipe);
    }
    for (const p of params) {
      obj.plan.params.push(p);
      obj.values[p.id] = p.value;
    }
    changed.push(part.id);
  }
  if (warnings.length) console.warn(`[remix ${obj.id}] ${warnings.join("; ")}`);
  if (!changed.length && !removeIds.length) throw new Error("no usable changes");
  obj.structureRev++;
  invalidatePanels(obj.id);
  for (const id of changed) {
    try {
      const pm = await buildPart(obj, id);
      if (pm) emit({ type: "part", part: pm, params: manifest(obj).params, values: obj.values });
    } catch (err) {
      console.error(`[remix ${obj.id}] build ${id} failed`, err);
      obj.plan.parts = obj.plan.parts.filter((p) => p.id !== id || obj.parts[id]);
      emit({ type: "error", message: friendlyError(err) });
    }
  }
  obj.rev++;
  save(obj);
  emit({ type: "done", summary: String(raw.summary ?? instruction).slice(0, 60), manifest: manifest(obj) });
  prewarmPanels(obj, 4, 2).catch(() => {});
}
