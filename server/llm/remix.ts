/**
 * Remix: a one-tap generative edit ("Add a propeller", "Make the handle
 * droop"). The model answers in the same recipe format as the planner; new
 * and replaced parts are compiled, merged into the plan and built in Blender.
 */
import type { Feature, ObjectManifest, PartManifest, Stroke } from "../../shared/plan.ts";
import { env } from "../env.ts";
import { buildPart, friendlyError } from "../pipeline.ts";
import { compileRecipe, newBBoxCache, refreshFills } from "../plan/compile.ts";
import { withStuckChildren } from "../plan/stick.ts";
import { touchParents } from "../plan/touch.ts";
import { round } from "../../shared/geometry.ts";
import { renderSketch } from "../sketch/raster.ts";
import { manifest, save, type StoredObject } from "../store.ts";
import { extractJson } from "./json.ts";
import { invalidatePanels, prewarmPanels } from "./panel.ts";
import { imagePart, sketchImages, strokeSummary } from "./planner.ts";
import { CUSTOM_SHAPES, PLANNER_SYSTEM } from "./prompts.ts";
import { chat } from "./venice.ts";

export type RemixEvent =
  | { type: "status"; message: string }
  | { type: "remove"; ids: string[] }
  /** the instruction corrects what the drawing (or one part) is: read it again as that */
  | { type: "reinterpret"; what: string; part?: string }
  | { type: "part"; part: PartManifest; params: ObjectManifest["params"]; values: Record<string, number> }
  | { type: "done"; summary: string; manifest: ObjectManifest }
  | { type: "error"; message: string };

const REMIX_SYSTEM = `You edit a 3D model that was built from a person's hand drawing.
Each part is a recipe: which strokes it is drawn with and how it is built ("make"). You get the current
recipes with each part's drawn bounding box, the drawing (image 1) and the same drawing with a coordinate grid and
stroke ids (image 2), the selected part(s) and an instruction.
Make the smallest change that fulfils the instruction, keeping the person's drawing intact.

- To ADD geometry that was not drawn, add a part with "make":"custom", "strokes":[] and "shapes" written in
  drawing coordinates so it attaches to the right place (use the bounding boxes). Set "on" to the part it attaches to.
- To RESHAPE a drawn part, return the same id with a changed recipe (it may keep its strokes).
- To REMOVE a part, list its id in "remove".
- Give new parts a clear "name", a colour and finish that fit the object, and "labels" for their controls.
- If the instruction CORRECTS what the drawing is ("it's a fan", "this is a ceiling fan, not a propeller",
  "I drew a dog"), never just rename parts: reply only {"reinterpret":"a desk fan"} and the drawing is read
  again as that thing. If it says what one selected part is, reply {"reinterpret":"a spoiler","part":"<id>"}.
FRAME: X right, Y up, Z toward the viewer; drawing units (longest side of the drawing spans -1..1).
A part's depth extent is roughly ±(its drawn height × 0.45) around its z unless stated.
${CUSTOM_SHAPES}

Recipe fields: {"id","name","role","strokes":[...],"make":"body|round|flat|puff|fold|tube|disc|ball|box|custom",
"axis","depth","thickness","z","hinge","mirror":"z|x","on","anchor","stick":"surface","color","finish","labels","shapes"}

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
        { role: "user", content: [imagePart(renderSketch(obj.strokes, { size: 512 })), imagePart(renderSketch(obj.strokes, { size: 640, annotate: true })), { type: "text", text: user }] },
      ],
    });
  let res;
  try {
    res = await call(env.modelPlanner);
  } catch (err) {
    console.warn(`[remix] ${env.modelPlanner} failed (${(err as Error).message}); trying ${env.modelFallback}`);
    res = await call(env.modelFallback);
  }
  const raw = extractJson(res.choices[0]?.message?.content ?? "") as { summary?: string; parts?: unknown[]; remove?: unknown[]; reinterpret?: unknown; part?: unknown };
  if (typeof raw.reinterpret === "string" && raw.reinterpret.trim()) {
    const part = typeof raw.part === "string" && obj.plan.parts.some((p) => p.id === raw.part) ? raw.part : undefined;
    emit({ type: "reinterpret", what: raw.reinterpret.trim().slice(0, 60), ...(part ? { part } : {}) });
    return;
  }
  emit({ type: "status", message: "Building in Blender" });

  // remove
  const removeIds = (Array.isArray(raw.remove) ? raw.remove.map(String) : []).filter((id) => obj.plan.parts.some((p) => p.id === id));
  // what fills a removed container (the coffee in a mug) goes with it
  for (const p of obj.plan.parts) if (p.follow && p.on && removeIds.includes(p.on) && !removeIds.includes(p.id)) removeIds.push(p.id);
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

  await applyParts(obj, Array.isArray(raw.parts) ? raw.parts : [], { removed: removeIds.length, summary: String(raw.summary ?? instruction), emit });
}

/**
 * Compiles recipe parts against the object's existing parts (so surfaces and
 * attachments resolve), merges them into the plan, builds them in Blender and
 * reports each one as it lands.
 */
async function applyParts(
  obj: StoredObject,
  rawParts: unknown[],
  opts: { removed: number; summary: string; emit: (e: RemixEvent) => void; onlyStrokes?: Set<string>; features?: Feature[] },
): Promise<string[]> {
  const { emit } = opts;
  const bboxes = newBBoxCache(obj.plan.view);
  obj.recipes.forEach((r, i) => compileRecipe(r, i, obj.strokes, bboxes, () => {}));
  const warnings: string[] = [];
  const changed: string[] = [];
  for (const [i, rp] of rawParts.slice(0, 10).entries()) {
    if (opts.onlyStrokes && rp && typeof rp === "object") {
      // a drawn add-on is built from the new lines only; never re-use the original ones
      const r = rp as { id?: unknown; strokes?: unknown };
      r.strokes = Array.isArray(r.strokes) ? r.strokes.map(String).filter((id) => opts.onlyStrokes!.has(id)) : [];
      const base = String(r.id ?? `added_${i + 1}`);
      let id = base;
      let k = 2;
      while (obj.plan.parts.some((p) => p.id === id) || changed.includes(id)) id = `${base}_${k++}`;
      r.id = id;
    }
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
  if (!changed.length && !opts.removed) throw new Error("no usable changes");
  // coffee poured into a mug is shaped from the mug's inside (and a reshaped mug refits its coffee)
  for (const id of refreshFills(obj, changed, (m) => console.log(`[fill ${obj.id}] ${m}`))) if (!changed.includes(id)) changed.push(id);
  for (const f of opts.features ?? []) {
    const parts = f.parts.filter((id) => changed.includes(id));
    if (parts.length && !obj.plan.features.some((g) => g.text === f.text)) obj.plan.features.push({ text: f.text, parts });
  }
  // invented add-ons left hanging in the air (a neck under a heart) move until they meet their parent
  const touched = touchParents(obj.plan, obj.recipes, obj.strokes, obj.values, { focus: new Set(changed), log: (m) => console.log(`[touch ${obj.id}] ${m}`) });
  obj.structureRev++;
  invalidatePanels(obj.id);
  for (const id of withStuckChildren(obj.plan.parts, [...changed, ...touched])) {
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
  emit({ type: "done", summary: opts.summary.slice(0, 60), manifest: manifest(obj) });
  prewarmPanels(obj, 4, 2).catch(() => {});
  return changed;
}

/**
 * Draw on it: the person drew new lines on top of their model (wheels under a
 * plane, apples on a tree). The new lines share the original drawing's
 * coordinates, so the vision model reads only them and builds new parts from
 * them, attached to the parts they touch.
 */
export async function addDrawn(obj: StoredObject, drawn: Stroke["points"][], emit: (e: RemixEvent) => void): Promise<void> {
  emit({ type: "status", message: "Reading your new lines" });
  let n = obj.strokes.reduce((m, s) => Math.max(m, Number(s.id.slice(1)) || 0), 0);
  const added: Stroke[] = drawn.filter((pts) => pts.length > 1).map((points) => ({ id: `s${++n}`, points }));
  if (!added.length) throw new Error("Draw a few lines first.");
  obj.strokes = [...obj.strokes, ...added];
  const ids = added.map((s) => s.id);
  const { clean, grid } = sketchImages(obj.strokes);
  const text = [
    `This drawing of "${obj.plan.title}" (${obj.plan.subject}, ${obj.plan.view} view) has already been built in 3D.`,
    "Image 1 is the drawing as the person sees it. Image 2 has the coordinate grid and each stroke labelled with its id.",
    `The person has just drawn NEW strokes ${ids.join(", ")} on top of it to ADD something to the model.`,
    "",
    "Parts already built (recipes with their drawn bounding boxes):",
    recipesContext(obj),
    "",
    "New strokes (simplified polylines in drawing units):",
    strokeSummary(added),
    "",
    "Reply with the usual JSON. \"parts\" must contain ONLY new parts built from the new strokes: every new stroke in",
    "exactly one new part, new unique ids, \"on\" set to the existing part each one touches or belongs to. Use",
    "\"mirror\" as usual (wheels or legs drawn on a side view need \"mirror\":\"z\"). Keep title and view as they are.",
    "\"features\": 1 or 2 short phrases about what was added, linked to the new part ids. \"summary\": max 6 words, like \"Added landing wheels\".",
  ].join("\n");
  const call = async (model: string) =>
    chat({
      model,
      max_tokens: 6000,
      temperature: 0.3,
      venice_parameters: { disable_thinking: true },
      messages: [
        { role: "system", content: PLANNER_SYSTEM },
        { role: "user", content: [imagePart(clean), imagePart(grid), { type: "text", text }] },
      ],
    });
  let res;
  try {
    res = await call(env.modelPlanner);
  } catch (err) {
    console.warn(`[addon] ${env.modelPlanner} failed (${(err as Error).message}); trying ${env.modelFallback}`);
    res = await call(env.modelFallback);
  }
  const raw = extractJson(res.choices[0]?.message?.content ?? "") as { summary?: string; parts?: unknown[]; features?: unknown[] };
  emit({ type: "status", message: "Building in Blender" });
  const features: Feature[] = (Array.isArray(raw.features) ? raw.features : [])
    .map((f) => (f && typeof f === "object" ? (f as { text?: unknown; parts?: unknown }) : null))
    .filter((f): f is { text?: unknown; parts?: unknown } => !!f && typeof f.text === "string")
    .map((f) => ({ text: String(f.text).slice(0, 60), parts: Array.isArray(f.parts) ? f.parts.map(String) : [] }));
  const parts = Array.isArray(raw.parts) ? raw.parts : [];
  try {
    const changed = await applyParts(obj, parts, { removed: 0, summary: String(raw.summary ?? "Added your drawing"), emit, onlyStrokes: new Set(ids), features });
    // lines that ended up in no part are not kept
    const used = new Set(obj.recipes.flatMap((r) => r.strokes));
    if (changed.length) obj.strokes = obj.strokes.filter((s) => !ids.includes(s.id) || used.has(s.id));
  } catch (err) {
    obj.strokes = obj.strokes.filter((s) => !ids.includes(s.id));
    throw err;
  }
  save(obj);
}
