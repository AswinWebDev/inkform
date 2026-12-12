/**
 * Direct part edits (delete, hide, show, duplicate, mirror, match a sibling)
 * and undo for every structural edit.
 *
 * Undo works with snapshots: before and after a structural edit the object's
 * plan, recipes, values, strokes and look are written to
 * data/objects/<id>/history/<snap>.json, and the browser records both ids.
 * Undo and redo restore a snapshot and rebuild; part GLBs are content-hashed,
 * so restoring is mostly cache hits.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Num, Param, Part, Vec3 } from "../shared/plan.ts";
import type { Recipe } from "../shared/recipe.ts";
import { invalidatePanels } from "./llm/panel.ts";
import { buildPart, enqueue } from "./pipeline.ts";
import { compileRecipe, compileRecipes, newBBoxCache, refreshFills } from "./plan/compile.ts";
import { withStuckChildren } from "./plan/stick.ts";
import { manifest, objectDir, save, type StoredObject } from "./store.ts";

export const PART_OPS = ["delete", "hide", "show", "duplicate", "mirror", "match", "gizmo"] as const;
export type PartOp = (typeof PART_OPS)[number];

const SNAP_RE = /^h[a-z0-9]{6,24}$/;
const KEEP = 60;

function historyDir(obj: StoredObject) {
  return path.join(objectDir(obj.id), "history");
}

/** Saves the object's current structure; returns the snapshot id. */
export function snapshot(obj: StoredObject): string {
  const id = `h${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
  const dir = historyDir(obj);
  fs.mkdirSync(dir, { recursive: true });
  const data = { plan: obj.plan, recipes: obj.recipes, values: obj.values, strokes: obj.strokes, style: obj.style, look: obj.look, featureStatus: obj.featureStatus };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(data));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP))) fs.rmSync(path.join(dir, f), { force: true });
  return id;
}

/** Restores a snapshot (undo / redo of a structural edit). */
export async function revert(obj: StoredObject, snap: string) {
  if (!SNAP_RE.test(snap)) throw new Error("bad snapshot id");
  const file = path.join(historyDir(obj), `${snap}.json`);
  if (!fs.existsSync(file)) throw new Error("That step is too old to undo.");
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as Pick<StoredObject, "plan" | "recipes" | "values" | "strokes" | "style" | "look" | "featureStatus">;
  return enqueue(obj.id, async () => {
    obj.plan = data.plan;
    obj.recipes = data.recipes;
    obj.values = data.values;
    obj.strokes = data.strokes;
    obj.style = data.style;
    obj.look = data.look;
    obj.featureStatus = data.featureStatus;
    for (const id of Object.keys(obj.parts)) if (!obj.plan.parts.some((p) => p.id === id)) delete obj.parts[id];
    obj.structureRev++;
    invalidatePanels(obj.id);
    for (const p of obj.plan.parts) await buildPart(obj, p.id);
    obj.rev++;
    save(obj);
    return manifest(obj);
  });
}

/** Removes parts; their children move to the removed part's parent. */
export function removeParts(obj: StoredObject, ids: string[]) {
  for (const id of ids) {
    const gone = obj.plan.parts.find((p) => p.id === id);
    if (!gone) continue;
    obj.plan.parts = obj.plan.parts.filter((p) => p.id !== id);
    obj.recipes = obj.recipes.filter((r) => r.id !== id);
    obj.plan.params = obj.plan.params.filter((p) => !p.id.startsWith(`${id}__`));
    for (const k of Object.keys(obj.values)) if (k.startsWith(`${id}__`)) delete obj.values[k];
    delete obj.parts[id];
    for (const p of obj.plan.parts) if (p.on === id) p.on = gone.on;
    for (const r of obj.recipes) if (r.on === id) r.on = gone.on;
    obj.plan.features = obj.plan.features.map((f) => ({ ...f, parts: f.parts.filter((x) => x !== id) })).filter((f) => f.parts.length);
  }
}

function freshId(obj: StoredObject, base: string) {
  let id = base;
  let k = 2;
  while (obj.plan.parts.some((p) => p.id === id)) id = `${base}_${k++}`;
  return id;
}

function nextStrokeId(obj: StoredObject) {
  return obj.strokes.reduce((m, s) => Math.max(m, Number(s.id.slice(1)) || 0), 0) + 1;
}

/** Compiles a recipe against the object's current parts and puts it in place of `replaceId` (or adds it). */
function compileInto(obj: StoredObject, recipe: Recipe, replaceId?: string, extra?: (p: Part) => void): string | null {
  const bboxes = newBBoxCache(obj.plan.view, obj.plan.clean !== false);
  obj.recipes.forEach((r, i) => r.id !== replaceId && compileRecipe(r, i, obj.strokes, bboxes, () => {}));
  const out = compileRecipe(recipe, obj.recipes.length, obj.strokes, bboxes, () => {});
  if (!out) return null;
  const { part, params } = out;
  extra?.(part);
  if (part.on && !obj.plan.parts.some((p) => p.id === part.on && p.id !== part.id)) part.on = undefined;
  if (replaceId) {
    const keepValues = Object.fromEntries(Object.entries(obj.values).filter(([k]) => k.startsWith(`${replaceId}__`)));
    obj.plan.parts = obj.plan.parts.map((p) => (p.id === replaceId ? part : p));
    obj.recipes = obj.recipes.map((r) => (r.id === replaceId ? out.recipe : r));
    obj.plan.params = obj.plan.params.filter((p) => !p.id.startsWith(`${replaceId}__`));
    for (const p of params) {
      obj.plan.params.push(p);
      obj.values[p.id] = keepValues[p.id] ?? p.value;
    }
  } else {
    const at = obj.plan.parts.findIndex((p) => p.id === recipe.on);
    obj.plan.parts.splice(at >= 0 ? at + 1 : obj.plan.parts.length, 0, part);
    obj.recipes.push(out.recipe);
    for (const p of params) {
      obj.plan.params.push(p);
      obj.values[p.id] = p.value;
    }
  }
  return part.id;
}

/** Hidden per-part controls the move / rotate / scale gizmo drives (not shown in panels). */
export const GIZMO_KEYS = ["ux", "uy", "uz", "urx", "ury", "urz", "us"] as const;

function gizmoParams(part: Part): Param[] {
  const P = (k: string) => `${part.id}__${k}`;
  const mk = (k: string, label: string, kind: Param["kind"], value: number, min: number, max: number): Param => ({
    id: P(k), label, kind, value, min, max, step: kind === "angle" ? 1 : 0.005, unit: kind === "angle" ? "°" : "", affects: [part.id], description: `${label} (${part.name})`,
  });
  return [
    mk("ux", "Move X", "length", 0, -4, 4),
    mk("uy", "Move Y", "length", 0, -4, 4),
    mk("uz", "Move Z", "length", 0, -4, 4),
    mk("urx", "Turn X", "angle", 0, -180, 180),
    mk("ury", "Turn Y", "angle", 0, -180, 180),
    mk("urz", "Turn Z", "angle", 0, -180, 180),
    mk("us", "Scale", "factor", 1, 0.15, 5),
  ];
}

/** Lets the gizmo move, turn and scale a part: adds its hidden controls and wires them into its transform. */
function enableGizmo(obj: StoredObject, part: Part): boolean {
  if (obj.plan.params.some((p) => p.id === `${part.id}__ux`)) return false;
  // a fill (coffee in a mug) moves with its container and has no transform of its own
  if (part.follow) return false;
  const P = (k: string) => `${part.id}__${k}`;
  const wrap = (v: Num | undefined, fallback: number, k: string, op: "+" | "*"): Num => (v === undefined ? (op === "+" ? P(k) : `${fallback} * ${P(k)}`) : `(${v}) ${op} ${P(k)}`);
  const mv = part.move ?? [0, 0, 0];
  const rt = part.rotate;
  const sc = part.scale;
  part.move = [wrap(mv[0], 0, "ux", "+"), wrap(mv[1], 0, "uy", "+"), wrap(mv[2], 0, "uz", "+")] as Vec3;
  part.rotate = [wrap(rt?.[0], 0, "urx", "+"), wrap(rt?.[1], 0, "ury", "+"), wrap(rt?.[2], 0, "urz", "+")] as Vec3;
  part.scale = [wrap(sc?.[0], 1, "us", "*"), wrap(sc?.[1], 1, "us", "*"), wrap(sc?.[2], 1, "us", "*")] as Vec3;
  for (const p of gizmoParams(part)) {
    obj.plan.params.push(p);
    obj.values[p.id] = p.value;
  }
  return true;
}

export interface EditResult {
  manifest: ReturnType<typeof manifest>;
  snap: { from: string; to: string };
  /** a part to select afterwards (the copy, or null after a delete) */
  select: string | null;
}

export async function editPart(obj: StoredObject, partId: string, op: PartOp, from?: string): Promise<EditResult> {
  const part = obj.plan.parts.find((p) => p.id === partId);
  const recipe = obj.recipes.find((r) => r.id === partId);
  if (!part) throw new Error("That part isn't on this object anymore.");
  // a fill has its container's shape and transform: a copy or a mirror image would sit in the same place
  if (part.follow && (op === "duplicate" || op === "mirror")) {
    const host = obj.plan.parts.find((p) => p.id === part.on);
    throw new Error(`The ${part.name.toLowerCase()} fills the ${host?.name.toLowerCase() ?? "part it is in"}: ${op === "duplicate" ? "copy" : "mirror"} that instead.`);
  }
  const before = snapshot(obj);
  let select: string | null = partId;
  const rebuild: string[] = [];
  await enqueue(obj.id, async () => {
    switch (op) {
      case "delete": {
        if (obj.plan.parts.length <= 1) throw new Error("An object needs at least one part. Delete the whole object instead.");
        // what fills a container (the coffee in a mug) only exists inside it: it goes too
        const fills = obj.plan.parts.filter((p) => p.follow && p.on === partId).map((p) => p.id);
        if (obj.plan.parts.length <= 1 + fills.length) throw new Error("An object needs at least one part. Delete the whole object instead.");
        removeParts(obj, [partId, ...fills]);
        select = null;
        break;
      }
      case "hide":
      case "show": {
        part.visible = op === "hide" ? 0 : undefined;
        rebuild.push(partId);
        break;
      }
      case "duplicate": {
        if (!recipe) throw new Error("This part can't be copied.");
        const id = freshId(obj, `${partId}_copy`);
        const copy: Recipe = { ...structuredClone(recipe), id, name: `${part.name} copy` };
        // a copy sits beside the original: its strokes are copied and shifted
        let n = nextStrokeId(obj);
        const xs = recipe.strokes.flatMap((s) => obj.strokes.find((t) => t.id === s)?.points.map((p) => p[0]) ?? []);
        const w = xs.length ? Math.max(...xs) - Math.min(...xs) : 0.2;
        const dx = Math.max(w * 1.15, 0.12);
        copy.strokes = recipe.strokes.map((sid) => {
          const src = obj.strokes.find((t) => t.id === sid);
          const nid = `s${n++}`;
          if (src) obj.strokes.push({ id: nid, points: src.points.map(([x, y]) => [Math.round((x + dx) * 10000) / 10000, y] as [number, number]) });
          return nid;
        });
        if (copy.make === "custom" && copy.shapes) copy.shapes = JSON.parse(JSON.stringify(copy.shapes).replace(/"center":\[(-?[\d.]+)/g, (_m, x) => `"center":[${Number(x) + dx}`));
        const made = compileInto(obj, copy);
        if (!made) throw new Error("This part can't be copied.");
        rebuild.push(made);
        select = made;
        break;
      }
      case "mirror": {
        if (!recipe) throw new Error("This part can't be mirrored.");
        const axis = obj.plan.view === "front" ? "x" : "z";
        const next: Recipe = { ...recipe, mirror: recipe.mirror ? null : axis };
        compileInto(obj, next, partId);
        rebuild.push(partId);
        break;
      }
      case "gizmo": {
        if (part.follow) {
          const host = obj.plan.parts.find((p) => p.id === part.on);
          throw new Error(`The ${part.name.toLowerCase()} moves with the ${host?.name.toLowerCase() ?? "part it is in"}. Select that to move it.`);
        }
        enableGizmo(obj, part);
        break;
      }
      case "match": {
        const source = obj.recipes.find((r) => r.id === from);
        const sourcePart = obj.plan.parts.find((p) => p.id === from);
        if (!recipe || !source || !sourcePart || from === partId) throw new Error("Pick another part to copy the shape from.");
        // copy the sibling's shape, moved so its attachment point lands on this part's attachment point
        const pa = part.pivot ?? [0, 0, 0];
        const pb = sourcePart.pivot ?? [0, 0, 0];
        const dx = Number(pa[0]) - Number(pb[0]);
        const dy = Number(pa[1]) - Number(pb[1]);
        let n = nextStrokeId(obj);
        const strokes = source.strokes.map((sid) => {
          const src = obj.strokes.find((t) => t.id === sid);
          const nid = `s${n++}`;
          if (src) obj.strokes.push({ id: nid, points: src.points.map(([x, y]) => [Math.round((x + dx) * 10000) / 10000, Math.round((y + dy) * 10000) / 10000] as [number, number]) });
          return nid;
        });
        // the old lines of this part are no longer used
        const oldStrokes = new Set(recipe.strokes);
        const next: Recipe = { ...structuredClone(source), id: partId, name: part.name, role: recipe.role, on: recipe.on, z: recipe.z, mirror: recipe.mirror, strokes };
        if (!compileInto(obj, next, partId)) throw new Error("The shape couldn't be copied.");
        const used = new Set(obj.recipes.flatMap((r) => r.strokes));
        obj.strokes = obj.strokes.filter((s) => !oldStrokes.has(s.id) || used.has(s.id));
        rebuild.push(partId);
        // values of the copied part follow the source's current values
        for (const [k, v] of Object.entries(obj.values)) if (k.startsWith(`${from}__`)) obj.values[`${partId}__${k.slice(from!.length + 2)}`] = v;
        break;
      }
    }
    // a fill whose container was rebuilt (mirrored, matched) or that was copied is fitted again
    if (op !== "hide" && op !== "show" && op !== "gizmo") {
      for (const id of refreshFills(obj, [partId, ...rebuild], (m) => console.log(`[fill ${obj.id}] ${m}`))) if (!rebuild.includes(id)) rebuild.push(id);
    }
    obj.structureRev++;
    invalidatePanels(obj.id);
    for (const id of withStuckChildren(obj.plan.parts, rebuild)) await buildPart(obj, id);
    obj.rev++;
    save(obj);
  });
  const after = snapshot(obj);
  return { manifest: manifest(obj), snap: { from: before, to: after }, select };
}

/**
 * Switches an object between "Clean" (built from cleaned-up strokes: straight lines,
 * exact circles, equal legs on one floor line) and "Hand-drawn" (the exact lines).
 * Every recipe is compiled again; paint, hidden parts, gizmo moves and control
 * values carry over. Undoable like any other structural edit.
 */
export async function setClean(obj: StoredObject, clean: boolean): Promise<EditResult> {
  const before = snapshot(obj);
  await enqueue(obj.id, async () => {
    const { plan, recipes } = compileRecipes({ ...obj.plan, parts: obj.recipes }, obj.strokes, { clean });
    if (!plan.parts.length) throw new Error("This object couldn't be rebuilt that way.");
    const old = new Map(obj.plan.parts.map((p) => [p.id, p]));
    const gizmo = new Set(obj.plan.params.filter((p) => p.id.endsWith("__ux")).map((p) => p.id.slice(0, -4)));
    const oldValues = obj.values;
    obj.plan = { ...plan, ambiguity: obj.plan.ambiguity ?? null };
    obj.recipes = recipes;
    obj.values = {};
    for (const p of plan.params) obj.values[p.id] = p.id in oldValues ? oldValues[p.id]! : p.value;
    for (const part of obj.plan.parts) {
      const was = old.get(part.id);
      if (was) {
        part.color = was.color;
        part.finish = was.finish;
        if (was.visible !== undefined) part.visible = was.visible;
      }
      if (gizmo.has(part.id)) {
        enableGizmo(obj, part);
        for (const k of GIZMO_KEYS) {
          const id = `${part.id}__${k}`;
          if (id in oldValues) obj.values[id] = oldValues[id]!;
        }
      }
    }
    for (const id of Object.keys(obj.parts)) if (!obj.plan.parts.some((p) => p.id === id)) delete obj.parts[id];
    obj.structureRev++;
    invalidatePanels(obj.id);
    for (const p of obj.plan.parts) await buildPart(obj, p.id);
    obj.rev++;
    save(obj);
  });
  const after = snapshot(obj);
  return { manifest: manifest(obj), snap: { from: before, to: after }, select: null };
}
