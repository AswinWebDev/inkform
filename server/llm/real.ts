/**
 * "Real" for one part: the person is not happy with how a part came out (a
 * keyboard built as a standing wall with keys stuck on its face). The model
 * first recalls a reference for the real thing (its real size, whether it lies
 * flat or stands, where it sits, what it is made of), then describes it as a
 * few components in the part's own box. server/plan/real.ts places and builds
 * that from fixed primitives; parts that are pieces of the same real thing
 * (the drawn keys) are folded into it. Undoable like any structural edit.
 */
import type { ObjectManifest, PartManifest } from "../../shared/plan.ts";
import { familyName } from "../../shared/links.ts";
import { env } from "../env.ts";
import { removeParts } from "../edit.ts";
import { buildPart, enqueue } from "../pipeline.ts";
import { compileRecipe, newBBoxCache, refreshFills } from "../plan/compile.ts";
import { touchParents } from "../plan/touch.ts";
import { withStuckChildren } from "../plan/stick.ts";
import { parseRealSpec, partWorldBox, realBox, realRecipes, unionBox, isBox, type Box3, type RealSpec } from "../plan/real.ts";
import { planTransforms, resolvePart, strokeMap } from "../plan/resolve.ts";
import { manifest, save, type StoredObject } from "../store.ts";
import { extractJson } from "./json.ts";
import { invalidatePanels, prewarmPanels } from "./panel.ts";
import { imagePart, sketchImages } from "./planner.ts";
import { chat } from "./venice.ts";

export type RealEvent =
  | { type: "status"; message: string }
  | { type: "remove"; ids: string[] }
  | { type: "part"; part: PartManifest; params: ObjectManifest["params"]; values: Record<string, number> }
  | { type: "done"; summary: string; manifest: ObjectManifest }
  | { type: "error"; message: string };

export const REAL_SYSTEM = `You rebuild ONE part of a 3D model the way the REAL object is made.
A person drew something by hand; the part was built from their lines and they are not happy with it (a keyboard
came out as a standing wall, a car seat as a blob). You get the drawing (image 1), the same drawing with a
coordinate grid and stroke ids (image 2), the object, the selected part and the other parts with their current
3D boxes (drawing units: X right, Y up, Z toward the viewer).

First recall a reference for the real thing, then build it:
1. "what": what it really is ("computer keyboard"). Use the person's own words if they gave them.
2. "reference": one or two sentences: its real size in cm, how it stands or lies (a keyboard lies flat on the
   desk; a monitor stands upright), where it sits relative to the rest (a keyboard lies on the desk in front of
   the monitor), and its main visible components with their real proportions (a slim case, keys in 5-6 rows).
3. "size": the real size in cm as [x, y, z] for the way it is drawn: x = left-right in the drawing, y = up,
   z = toward the viewer. Keyboard drawn from the front: [44, 3, 14].
4. "pose": "flat" if it lies on a surface (its drawn height is only its foreshortened top: keyboards, books,
   rugs, trays, phones on a table), else "upright" (the drawn height is its real height).
5. "place": "as_drawn" (stays where it is), "ground" (stands on the same ground as the rest),
   "ground_in_front" (on the ground in front of the rest: a keyboard drawn below a monitor),
   "ground_behind".
6. "replaces": ids of other parts that are really pieces of this same thing and are rebuilt by it (the keys or
   buttons drawn on a keyboard). Never list unrelated parts.
7. "components": at most 10 pieces that make the real thing recognisable, each
   {"name","shape":"box|cylinder|ball|cone|torus|heart|star","axis":"x|y|z","at":[x,y,z],"size":[x,y,z],
    "round":0..0.5,"taper":0..1,"grid":{"count":[nx,ny,nz],"span":[sx,sy,sz]},"color":"#rrggbb",
    "finish":"matte|satin|glossy|ceramic|metal|chrome|glass|wood|rubber|fabric|glow"}
   - "at" (centre) and "size" are FRACTIONS of the thing's box: x 0 = left .. 1 = right, y 0 = bottom .. 1 = top,
     z 0 = back .. 1 = front. The main body usually has "at":[0.5,0.5,0.5] or sits at the bottom.
   - "axis": the long axis of a cylinder / cone, the hole axis of a torus (ring).
   - "heart" / "star": a puffy outline facing the viewer (heart balloons, star cushions), "size" z = its thickness.
   - "round": rounded edges (0 sharp, 0.2 soft, 0.5 pill). "taper": cones only (1 pointed).
   - "grid" repeats the piece: count copies along x, y, z, spread over span (fractions of the box) around "at"
     (keys: {"count":[14,1,5],"span":[0.9,0,0.75]} with "size" of ONE key). Use it for keys, buttons, windows,
     slats, studs, bolts.
   - Pieces must touch or overlap so the thing is one solid object: keys sit ON TOP of the case
     (key "at" y = top of the case + half a key). Nothing floats.
   - Natural, soft or living things (tree crowns, bushes, clouds, animals, fruit) are a few large OVERLAPPING
     balls / cones / cylinders, never grids. Grids are for regular man-made repeats only.
   - The drawing is a quick sketch: build the REAL thing's layout and counts (a real keyboard has 5-6 rows of
     about 14 keys; a real window has its frame and panes), not the simplified sketch (10 squares in a row),
     unless the person's words ask for something else. Keep the drawn size, place and main colours.
   - Special pieces sit where they are on the real thing (a keyboard's spacebar in the front row, a power
     button in a corner, a handle on the door's edge).
   - Colours: keep the part's current colour for its main body unless it is clearly wrong; real colours for the
     rest, with small repeated pieces (keys, buttons) a visibly different shade from the body so they read.

Reply with JSON only, keys in this order:
{"what":"...","reference":"...","size":[x,y,z],"pose":"flat|upright","place":"...","replaces":[],"components":[...]}`;

const r2 = (v: number) => Math.round(v * 100) / 100;
const fmtBox = (b: Box3) => `x ${r2(b.x0)}..${r2(b.x1)}, y ${r2(b.y0)}..${r2(b.y1)}, z ${r2(b.z0)}..${r2(b.z1)}`;

/** Current world boxes of every part, from their resolved shapes and transforms. */
function worldBoxes(obj: StoredObject): Map<string, Box3> {
  const sm = strokeMap(obj.strokes);
  const transforms = planTransforms(obj.plan, obj.values);
  const out = new Map<string, Box3>();
  for (const p of obj.plan.parts) {
    if (p.visible !== undefined && Number(p.visible) === 0) continue;
    const { concrete } = resolvePart(p, obj.values, sm, transforms.get(p.id));
    const b = partWorldBox(concrete);
    if (isBox(b)) out.set(p.id, b);
  }
  return out;
}

/** Parts drawn on or attached to a part (a monitor's screen and stand, a keyboard's keys): candidates to fold in. */
export function piecesOf(obj: StoredObject, partId: string, boxes: Map<string, Box3>): string[] {
  const mine = boxes.get(partId);
  const near = (b: Box3 | undefined) => !!b && !!mine && b.x1 > mine.x0 - 0.05 && b.x0 < mine.x1 + 0.05 && b.y1 > mine.y0 - 0.05 && b.y0 < mine.y1 + 0.05;
  const parent = obj.plan.parts.find((p) => p.id === partId)?.on;
  return obj.plan.parts.filter((p) => p.id !== partId && p.id !== parent && (p.on === partId || near(boxes.get(p.id)))).map((p) => p.id);
}

export function realUserText(obj: StoredObject, partId: string, boxes: Map<string, Box3>, hint?: string): string {
  const part = obj.plan.parts.find((p) => p.id === partId)!;
  const recipe = obj.recipes.find((r) => r.id === partId);
  const pieces = piecesOf(obj, partId, boxes);
  let withPieces = boxes.get(partId);
  for (const id of pieces) if (withPieces && boxes.get(id)) withPieces = unionBox(withPieces, boxes.get(id)!);
  const name = (id: string) => obj.plan.parts.find((p) => p.id === id)?.name ?? id;
  const lines = [
    `Object: "${obj.plan.title}" (${obj.plan.subject}), drawn in ${obj.plan.view} view.`,
    `Selected part: ${part.id} "${part.name}"${part.role ? ` (${part.role})` : ""}, built as ${recipe?.make ?? "custom"} from strokes ${recipe?.strokes.join(", ") || "none"}, colour ${part.color}.`,
    `Its current box: ${boxes.get(partId) ? fmtBox(boxes.get(partId)!) : "unknown"}.`,
    pieces.length
      ? `Pieces drawn on or attached to it: ${pieces.map((id) => `${id} "${name(id)}"`).join(", ")}. If they are pieces of the same real thing (a monitor's screen and stand, a keyboard's keys), list them in "replaces" and build them as components; your box then covers them all: ${withPieces ? fmtBox(withPieces) : ""}.`
      : "",
    hint ? `The person says it is / should be: ${hint}` : "",
    "Other parts:",
    ...obj.plan.parts
      .filter((p) => p.id !== partId)
      .map((p) => `- ${p.id} "${p.name}"${p.on ? ` on ${p.on}` : ""}${boxes.get(p.id) ? `: ${fmtBox(boxes.get(p.id)!)}` : ""}`),
    "\nWrite the JSON now.",
  ];
  return lines.filter(Boolean).join("\n");
}

async function askModel(obj: StoredObject, partId: string, boxes: Map<string, Box3>, hint?: string): Promise<unknown> {
  const { clean, grid } = sketchImages(obj.strokes);
  const call = (model: string) =>
    chat({
      model,
      max_tokens: 3000,
      temperature: 0.3,
      venice_parameters: { disable_thinking: true },
      messages: [
        { role: "system", content: REAL_SYSTEM },
        { role: "user", content: [imagePart(clean), imagePart(grid), { type: "text", text: realUserText(obj, partId, boxes, hint) }] },
      ],
    });
  let res;
  try {
    res = await call(env.modelPlanner);
  } catch (err) {
    console.warn(`[real] ${env.modelPlanner} failed (${(err as Error).message}); trying ${env.modelFallback}`);
    res = await call(env.modelFallback);
  }
  return extractJson(res.choices[0]?.message?.content ?? "");
}

/**
 * Applies a real-thing description to the object: the part (and the parts it
 * replaces) become custom parts built from fixed primitives in the real box.
 * Returns the ids of the parts that were (re)built. Exported for tests.
 */
export function applyRealSpec(obj: StoredObject, partId: string, spec: RealSpec, boxes: Map<string, Box3>): { built: string[]; removed: string[] } {
  const part = obj.plan.parts.find((p) => p.id === partId);
  const recipe = obj.recipes.find((r) => r.id === partId);
  if (!part) throw new Error("That part isn't on this object anymore.");
  const mine = boxes.get(partId);
  // only parts that belong to this one (attached to it, or overlapping it) can be folded in
  const pieces = new Set(piecesOf(obj, partId, boxes));
  const replaced = spec.replaces.filter((id) => id !== partId && pieces.has(id));
  // the box the model framed its pieces in: the part with the pieces it said it rebuilds
  let current: Box3 = mine ?? { x0: -0.2, x1: 0.2, y0: -0.2, y1: 0.2, z0: -0.1, z1: 0.1 };
  for (const id of replaced) if (boxes.get(id)) current = unionBox(current, boxes.get(id)!);
  // a drawn piece the real build makes again anyway (the monitor's own "Screen") is folded in too,
  // so the object doesn't end up with two screens
  const words = (name: string) => familyName(name).split(" ").filter((w) => w.length > 2);
  const pieceWords = new Set(spec.components.flatMap((c) => words(c.name)));
  const duplicates = [...pieces].filter((id) => {
    const w = words(obj.plan.parts.find((p) => p.id === id)?.name ?? "");
    return !replaced.includes(id) && w.length > 0 && w.every((x) => pieceWords.has(x));
  });
  // the part's own extra pieces from an earlier "real" build are rebuilt too
  const ownPieces = obj.plan.parts.filter((p) => p.on === partId && p.id.startsWith(`${partId}_`) && !obj.recipes.find((r) => r.id === p.id)?.strokes.length).map((p) => p.id);
  const folded = [...replaced, ...duplicates];
  const gone = new Set([...folded, ...ownPieces]);
  const others = [...boxes.entries()].filter(([id]) => id !== partId && !gone.has(id) && obj.plan.parts.find((p) => p.id === id)?.on !== partId).map(([, b]) => b);
  const box = realBox(spec, { current, others });
  const strokes = [...(recipe?.strokes ?? []), ...folded.flatMap((id) => obj.recipes.find((r) => r.id === id)?.strokes ?? [])];
  const taken = new Set(obj.plan.parts.map((p) => p.id).filter((id) => !gone.has(id) && id !== partId));
  const recipes = realRecipes(spec, box, { id: partId, name: part.name, role: spec.what || part.role, on: part.on && !gone.has(part.on) ? part.on : undefined, strokes }, taken);
  // a rebuilt piece keeps the colour the drawn piece had (the person's blue screen stays blue)
  for (const rc of recipes.slice(1)) {
    const w = new Set(words(rc.name));
    const was = folded.map((id) => obj.plan.parts.find((p) => p.id === id)).find((p) => p && words(p.name).some((x) => w.has(x)));
    if (was) {
      rc.color = was.color;
      rc.finish = was.finish;
    }
  }
  // children of folded-in parts now hang off the real part
  for (const p of obj.plan.parts) if (p.on && gone.has(p.on)) p.on = partId;
  for (const r of obj.recipes) if (r.on && gone.has(r.on)) r.on = partId;
  removeParts(obj, [...gone]);
  // compile against the rest of the object, then swap in
  const ctx = newBBoxCache(obj.plan.view, obj.plan.clean !== false);
  obj.recipes.forEach((r, i) => r.id !== partId && compileRecipe(r, i, obj.strokes, ctx, () => {}));
  const built: string[] = [];
  const keepValues = Object.fromEntries(Object.entries(obj.values).filter(([k]) => k.startsWith(`${partId}__`)));
  obj.plan.params = obj.plan.params.filter((p) => !p.id.startsWith(`${partId}__`));
  for (const k of Object.keys(keepValues)) delete obj.values[k];
  recipes.forEach((rc, i) => {
    const out = compileRecipe(rc, obj.recipes.length + i, obj.strokes, ctx, () => {});
    if (!out) return;
    const at = obj.plan.parts.findIndex((p) => p.id === out.part.id);
    if (at >= 0) obj.plan.parts[at] = out.part;
    else {
      const after = obj.plan.parts.findIndex((p) => p.id === partId);
      obj.plan.parts.splice(after >= 0 ? after + 1 + i : obj.plan.parts.length, 0, out.part);
    }
    const ri = obj.recipes.findIndex((r) => r.id === out.recipe.id);
    if (ri >= 0) obj.recipes[ri] = out.recipe;
    else obj.recipes.push(out.recipe);
    for (const p of out.params) {
      obj.plan.params.push(p);
      obj.values[p.id] = p.value;
    }
    built.push(out.part.id);
  });
  if (!built.includes(partId)) throw new Error("That couldn't be rebuilt. Try telling me what it is.");
  // a fill in the rebuilt part (coffee in a real mug) is fitted to its new inside
  for (const id of refreshFills(obj, built, (m) => console.log(`[fill ${obj.id}] ${m}`))) if (!built.includes(id)) built.push(id);
  // pieces framed in the part's box can miss its real outline (a neck under a heart's tip): they move to meet it
  for (const id of touchParents(obj.plan, obj.recipes, obj.strokes, obj.values, { focus: new Set(built), log: (m) => console.log(`[touch ${obj.id}] ${m}`) })) {
    if (!built.includes(id)) built.push(id);
  }
  return { built, removed: [...gone] };
}

export async function makeReal(obj: StoredObject, partId: string, hint: string | undefined, emit: (e: RealEvent) => void): Promise<void> {
  const part = obj.plan.parts.find((p) => p.id === partId);
  if (!part) throw new Error("That part isn't on this object anymore.");
  emit({ type: "status", message: `Looking up real ${(hint || part.name).toLowerCase()}s` });
  const boxes = worldBoxes(obj);
  const raw = await askModel(obj, partId, boxes, hint);
  const spec = parseRealSpec(raw, new Set(obj.plan.parts.map((p) => p.id)));
  if (!spec) throw new Error("I couldn't work out what the real thing looks like. Try telling me what it is.");
  console.log(`[real ${obj.id}] ${partId}: ${spec.what} — ${spec.reference}`);
  emit({ type: "status", message: `Building a real ${spec.what || part.name.toLowerCase()}` });
  await enqueue(obj.id, async () => {
    const { built, removed } = applyRealSpec(obj, partId, spec, boxes);
    if (removed.length) emit({ type: "remove", ids: removed });
    obj.structureRev++;
    invalidatePanels(obj.id);
    for (const id of withStuckChildren(obj.plan.parts, built)) {
      const pm = await buildPart(obj, id);
      if (pm) emit({ type: "part", part: pm, params: manifest(obj).params, values: obj.values });
    }
    obj.rev++;
    save(obj);
  });
  emit({ type: "done", summary: `Rebuilt as a real ${spec.what || part.name.toLowerCase()}`.slice(0, 60), manifest: manifest(obj) });
  prewarmPanels(obj, 4, 2).catch(() => {});
}
