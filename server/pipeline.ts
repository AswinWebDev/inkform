/**
 * Generation and editing pipeline.
 *
 * generate(): sketch -> streamed recipes -> each part built in Blender as soon
 *             as it is complete -> part GLBs streamed to the browser.
 * setParams(): only rebuilds parts whose geometry depends on the changed
 *             parameters; transform-only parameters never touch Blender.
 */
import { expandLinked, paramLinks } from "../shared/links.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { repaintLook, type Style } from "../shared/look.ts";
import type { ConcretePart, ObjectManifest, Param, PartManifest } from "../shared/plan.ts";
import { blender } from "./blender/pool.ts";
import { planSketch, type Usage } from "./llm/planner.ts";
import { chooseLook, heuristicLook } from "./llm/look.ts";
import { reviewReading } from "./llm/review.ts";
import { paramUsage, planTransforms, resolvePart, sanitizeValues, strokeMap } from "./plan/resolve.ts";
import { isFigure } from "./plan/figure.ts";
import { shouldStick, stickPayload, withStuckChildren } from "./plan/stick.ts";
import { manifest, objectDir, partManifest, save, type StoredObject } from "./store.ts";

export type JobEvent =
  | { type: "object"; id: string }
  | { type: "status"; stage: "reading" | "thinking" | "building" | "ready"; message: string }
  | { type: "interpretation"; title: string; subject: string; view: string; features: ObjectManifest["features"]; ambiguity: ObjectManifest["ambiguity"] }
  | { type: "part"; part: PartManifest; params: ObjectManifest["params"]; values: Record<string, number> }
  | { type: "manifest"; manifest: ObjectManifest; stats: Record<string, number | string> }
  | { type: "ambiguity"; ambiguity: NonNullable<ObjectManifest["ambiguity"]> }
  | { type: "error"; message: string };

/** Geometry key: node-level transforms (move/rotate/scale) are excluded on purpose. */
function geometryKey(c: ConcretePart): string {
  // a part stuck to its parent is placed in world space: its own transform shapes the build too
  const { move: _m, rotate: _r, scale: _s, ...geo } = c;
  if (c.stick) return crypto.createHash("sha1").update(JSON.stringify(c)).digest("base64url").slice(0, 16);
  return crypto.createHash("sha1").update(JSON.stringify(geo)).digest("base64url").slice(0, 16);
}

/** Serialises Blender builds per object so parts land in order. */
const chains = new Map<string, Promise<unknown>>();
export function enqueue<T>(objId: string, task: () => Promise<T>): Promise<T> {
  const prev = chains.get(objId) ?? Promise.resolve();
  const next = prev.then(task, task);
  chains.set(
    objId,
    next.catch(() => {}),
  );
  return next;
}

/** The Blender treatment a part gets in the object's current style. */
function styleOf(obj: StoredObject, partId: string): ConcretePart["style"] | undefined {
  const seed = [...partId].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 9973;
  if (obj.style === "lowpoly") return { surface: "facets", seed };
  if (obj.style !== "real") return undefined;
  const look = obj.look?.parts[partId] ?? heuristicLook(obj).parts[partId];
  return look ? { surface: look.surface, seed } : undefined;
}

/** Switches the object's look; geometry styles rebuild every part in Blender. */
export async function setStyle(obj: StoredObject, style: Style, needLook: boolean): Promise<ObjectManifest> {
  if (!obj.look && (needLook || style !== "sketch")) obj.look = await chooseLook(obj);
  // parts added after the look was chosen get a name-based look
  if (obj.look) {
    const missing = obj.plan.parts.filter((p) => !obj.look!.parts[p.id]);
    if (missing.length) {
      const h = heuristicLook(obj);
      for (const p of missing) obj.look.parts[p.id] = h.parts[p.id]!;
    }
  }
  return enqueue(obj.id, async () => {
    obj.style = style;
    for (const p of obj.plan.parts) await buildPart(obj, p.id);
    obj.rev++;
    save(obj);
    return manifest(obj);
  });
}

export async function buildPart(obj: StoredObject, partId: string): Promise<PartManifest | null> {
  const part = obj.plan.parts.find((p) => p.id === partId);
  if (!part) return null;
  const transforms = planTransforms(obj.plan, obj.values);
  const sm = strokeMap(obj.strokes);
  const { concrete, errors } = resolvePart(part, obj.values, sm, transforms.get(partId));
  const style = styleOf(obj, partId);
  if (style) concrete.style = style;
  // decorations (confetti, spots, eyes) are moved onto the parent's real surface in Blender
  const host = part.on ? obj.plan.parts.find((p) => p.id === part.on) : undefined;
  if (host) {
    const parent = resolvePart(host, obj.values, sm, transforms.get(host.id)).concrete;
    if (shouldStick(part, concrete, parent)) concrete.stick = stickPayload(parent);
  }
  const key = geometryKey(concrete);
  const file = `${partId}-${key}.glb`;
  const full = path.join(objectDir(obj.id), "parts", file);
  const prev = obj.parts[partId];
  let blenderErrors: string[] = [];
  if (!fs.existsSync(full)) {
    const res = await blender().run<{ id: string; ok: boolean; stats: { errors: string[]; stick?: Record<string, unknown> } }>({ cmd: "build_part", part: concrete, glb: full }, 30_000);
    blenderErrors = res.stats?.errors ?? [];
    if (res.stats?.stick) console.log(`[stick ${obj.id}] ${partId} ${JSON.stringify(res.stats.stick)}`);
  }
  const t = transforms.get(partId);
  obj.parts[partId] = {
    rev: (prev?.rev ?? 0) + (prev?.key === key ? 0 : 1),
    key,
    file,
    errors: [...errors, ...blenderErrors],
    transform: t ? { pivot: t.pivot, move: t.move, rotate: t.rotate, scale: t.scale } : undefined,
    visible: concrete.visible,
  };
  return partManifest(obj, partId);
}

function paramManifests(obj: StoredObject): ObjectManifest["params"] {
  return manifest(obj).params;
}

/** The object's photo for the vision model, if the person picked the item from one. */
function readPhoto(obj: StoredObject): { data: Buffer; mime: string } | undefined {
  if (!obj.photo || !/^photo\.(jpg|png)$/.test(obj.photo)) return undefined;
  try {
    return { data: fs.readFileSync(path.join(objectDir(obj.id), obj.photo)), mime: obj.photo.endsWith(".png") ? "image/png" : "image/jpeg" };
  } catch {
    return undefined;
  }
}

export interface GenerateOptions {
  emit: (e: JobEvent) => void;
}

export async function generate(obj: StoredObject, { emit }: GenerateOptions): Promise<void> {
  const started = performance.now();
  let firstPartMs = 0;
  let thinkingNotified = false;
  let usage: Usage | null = null;
  const pending: Promise<unknown>[] = [];
  emit({ type: "status", stage: "reading", message: "Reading your drawing" });
  try {
    await planSketch({
      strokes: obj.strokes,
      hint: obj.hint,
      photo: readPhoto(obj),
      onEvent: (e) => {
        switch (e.type) {
          case "thinking":
            if (!thinkingNotified) {
              thinkingNotified = true;
              emit({ type: "status", stage: "thinking", message: "Working out the parts" });
            }
            break;
          case "header": {
            obj.plan.subject = e.subject;
            obj.plan.title = e.title;
            obj.plan.view = e.view;
            obj.plan.up = e.view === "top" ? "z" : "y";
            obj.plan.features = e.features;
            obj.plan.ambiguity = e.ambiguity;
            emit({ type: "interpretation", title: e.title, subject: e.subject, view: e.view, features: e.features, ambiguity: e.ambiguity });
            emit({ type: "status", stage: "building", message: "Building in Blender" });
            break;
          }
          case "part": {
            if (obj.plan.parts.some((p) => p.id === e.part.id)) break;
            obj.plan.parts.push(e.part);
            obj.recipes.push(e.recipe);
            for (const p of e.params) {
              if (!obj.plan.params.some((q) => q.id === p.id)) {
                obj.plan.params.push(p);
                obj.values[p.id] = p.value;
              }
            }
            obj.structureRev++;
            const id = e.part.id;
            pending.push(
              enqueue(obj.id, async () => {
                const pm = await buildPart(obj, id);
                if (!pm) return;
                if (!firstPartMs) firstPartMs = Math.round(performance.now() - started);
                emit({ type: "part", part: pm, params: paramManifests(obj), values: obj.values });
              }),
            );
            break;
          }
          case "done": {
            usage = e.usage;
            obj.model = e.model;
            // The final compile is authoritative: it may rename duplicate ids, and it lays out
            // repeated parts together (equal legs, legs moved into depth), which the per-part
            // streamed compile could not. Every part is rebuilt; unchanged ones are cache hits.
            const finalIds = new Set(e.plan.parts.map((p) => p.id));
            obj.plan = { ...e.plan, parts: e.plan.parts };
            obj.recipes = e.recipes;
            for (const p of e.plan.params) if (!(p.id in obj.values)) obj.values[p.id] = p.value;
            for (const id of Object.keys(obj.parts)) if (!finalIds.has(id)) delete obj.parts[id];
            for (const p of e.plan.parts) {
              pending.push(
                enqueue(obj.id, async () => {
                  const before = obj.parts[p.id]?.key;
                  const pm = await buildPart(obj, p.id);
                  if (pm && obj.parts[p.id]?.key !== before) emit({ type: "part", part: pm, params: paramManifests(obj), values: obj.values });
                }),
              );
            }
            if (e.warnings.length) console.warn(`[generate ${obj.id}] warnings: ${e.warnings.join("; ")}`);
            break;
          }
        }
      },
    });
    await Promise.allSettled(pending);
    // parts whose build failed entirely are dropped so the scene stays clean
    obj.plan.parts = obj.plan.parts.filter((p) => obj.parts[p.id]);
    if (obj.plan.parts.length === 0) throw new Error("Blender could not build any part of this drawing");
    obj.status = "ready";
    obj.rev++;
    const u = usage as Usage | null;
    obj.stats = {
      totalMs: Math.round(performance.now() - started),
      firstPartMs,
      model: obj.model ?? "",
      promptTokens: u?.promptTokens ?? 0,
      completionTokens: u?.completionTokens ?? 0,
    };
    save(obj);
    emit({ type: "status", stage: "ready", message: "Ready — tap any part" });
    emit({ type: "manifest", manifest: manifest(obj), stats: obj.stats });
    // second opinion on the reading, while the person already explores the model (a figure picked from a
    // photo was read from its joints: nothing to second-guess)
    if (!obj.hint && !isFigure(obj.strokes)) {
      const ambiguity = await reviewReading(obj);
      if (ambiguity) {
        obj.plan.ambiguity = ambiguity;
        save(obj);
        emit({ type: "ambiguity", ambiguity });
      }
    }
  } catch (err) {
    obj.status = "failed";
    obj.error = (err as Error).message;
    save(obj);
    console.error(`[generate ${obj.id}]`, err);
    emit({ type: "error", message: friendlyError(err) });
  }
}

export function friendlyError(err: unknown): string {
  const msg = (err as Error)?.message ?? String(err);
  if (/429|rate/i.test(msg)) return "The model is busy right now. Your drawing is safe — try again in a moment.";
  if (/401|403|api key|VENICE_API_KEY/i.test(msg)) return "The server's model key isn't working. Your drawing is safe.";
  if (/timed out|timeout|ETIMEDOUT|ECONNRESET|fetch failed/i.test(msg)) return "The model took too long. Your drawing is safe — try again.";
  if (/no usable parts|no content/i.test(msg)) return "I couldn't make out the parts of this drawing. Try bolder, separate strokes.";
  return "Something went wrong building this one. Your drawing is safe — try again.";
}

export interface ParamResult {
  rev: number;
  values: Record<string, number>;
  parts: PartManifest[];
}

/**
 * Applies new parameter values. Transform-only parameters just update stored
 * transforms; geometry parameters rebuild the affected parts in Blender.
 */
export async function setParams(obj: StoredObject, incoming: Record<string, unknown>): Promise<ParamResult> {
  return enqueue(obj.id, async () => {
    const known: Param[] = obj.plan.params;
    // a change to one leg's length is a change to every leg's length
    const links = paramLinks(obj.plan.parts, known.map((p) => p.id));
    const changedIn: Record<string, number> = {};
    for (const [id, v] of Object.entries(incoming)) if (typeof v === "number" && v !== obj.values[id]) changedIn[id] = v;
    const next = sanitizeValues(known, { ...obj.values, ...incoming, ...expandLinked(changedIn, links) });
    const changed = known.filter((p) => next[p.id] !== obj.values[p.id]).map((p) => p.id);
    obj.values = next;
    if (changed.length === 0) return { rev: obj.rev, values: obj.values, parts: [] };
    const usage = paramUsage(obj.plan);
    const affected = new Set<string>();
    for (const id of changed) for (const part of usage.affects.get(id) ?? []) affected.add(part);
    const parts: PartManifest[] = [];
    for (const partId of withStuckChildren(obj.plan.parts, affected)) {
      const pm = await buildPart(obj, partId);
      if (pm) parts.push(pm);
    }
    obj.rev++;
    save(obj);
    return { rev: obj.rev, values: obj.values, parts };
  });
}

export async function setMaterial(
  obj: StoredObject,
  partIds: string[],
  color: string | undefined,
  finish: string | undefined,
  /** the exact look colour / material to restore (undo); otherwise the look follows the paint */
  look?: { color?: string; material?: string },
): Promise<PartManifest[]> {
  return enqueue(obj.id, async () => {
    const out: PartManifest[] = [];
    for (const id of partIds) {
      const part = obj.plan.parts.find((p) => p.id === id);
      if (!part) continue;
      if (color && /^#[0-9a-fA-F]{6}$/.test(color)) part.color = color.toLowerCase();
      if (finish) part.finish = finish as typeof part.finish;
      // with a look on, the look's colour is what shows: it follows the paint
      obj.look = repaintLook(obj.look, [id], { color: look?.color ?? color, finish, material: look?.material });
      const pm = await buildPart(obj, id);
      if (pm) out.push(pm);
    }
    obj.rev++;
    save(obj);
    return out;
  });
}

/** Full-object GLB (and optionally .blend) of the current revision. */
export async function exportObject(obj: StoredObject, format: "glb" | "blend"): Promise<string> {
  const transforms = planTransforms(obj.plan, obj.values);
  const sm = strokeMap(obj.strokes);
  const parts = obj.plan.parts.map((p) => {
    const c = resolvePart(p, obj.values, sm, transforms.get(p.id)).concrete;
    const style = styleOf(obj, p.id);
    if (style) c.style = style;
    const look = obj.style === "real" ? obj.look?.parts[p.id] : undefined;
    if (look) c.material = { ...c.material, color: look.color, real: look.material } as ConcretePart["material"];
    return c;
  });
  const dir = path.join(objectDir(obj.id), "exports");
  const file = path.join(dir, `${obj.id}-r${obj.rev}-${obj.style ?? "sketch"}.${format}`);
  if (fs.existsSync(file)) return file;
  await blender().run(
    format === "glb" ? { cmd: "build_object", parts, glb: file } : { cmd: "build_object", parts, blend: file },
    60_000,
  );
  return file;
}
