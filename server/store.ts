/**
 * Object store: one folder per generated object under data/objects/<id>/
 *   object.json   plan, recipes, strokes, parameter values, revisions
 *   parts/        one GLB per part per geometry key (cached: undo is instant)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Feature, ObjectManifest, PartManifest, Plan, Stroke } from "../shared/plan.ts";
import type { ObjectLook, Style } from "../shared/look.ts";
import type { Recipe } from "../shared/recipe.ts";
import { env } from "./env.ts";
import { paramUsage } from "./plan/resolve.ts";

export interface StoredPart {
  rev: number;
  key: string;
  file: string;
  errors: string[];
  transform?: { pivot?: number[]; move?: number[]; rotate?: number[]; scale?: number[] };
  visible: boolean;
}

export interface StoredObject {
  id: string;
  createdAt: number;
  updatedAt: number;
  /** bumped whenever geometry or values change */
  rev: number;
  /** bumped whenever the part / parameter structure changes (panels depend on it) */
  structureRev: number;
  strokes: Stroke[];
  hint?: string;
  /** the photo the person picked the item from (file in the object folder) */
  photo?: string;
  plan: Plan;
  recipes: Recipe[];
  values: Record<string, number>;
  parts: Record<string, StoredPart>;
  featureStatus?: Record<string, "kept" | "partial" | "missing">;
  status: "generating" | "ready" | "failed";
  error?: string;
  model?: string;
  stats?: Record<string, number | string>;
  style?: Style;
  look?: ObjectLook;
}

const objects = new Map<string, StoredObject>();
const saveTimers = new Map<string, NodeJS.Timeout>();

export const OBJECTS_DIR = path.join(env.dataDir, "objects");

export function newId(): string {
  return crypto.randomBytes(6).toString("base64url").replace(/[^A-Za-z0-9]/g, "x");
}

export function objectDir(id: string): string {
  if (!/^[A-Za-z0-9_-]{6,24}$/.test(id)) throw new Error("bad object id");
  return path.join(OBJECTS_DIR, id);
}

export function createObject(strokes: Stroke[], hint?: string, photo?: { data: Buffer; mime: string }): StoredObject {
  const id = newId();
  const now = Date.now();
  const photoFile = photo ? (photo.mime === "image/png" ? "photo.png" : "photo.jpg") : undefined;
  const obj: StoredObject = {
    id,
    createdAt: now,
    updatedAt: now,
    rev: 0,
    structureRev: 0,
    strokes,
    hint,
    plan: { subject: "", title: "", view: "side", up: "y", features: [], ambiguity: null, params: [], parts: [] },
    recipes: [],
    values: {},
    parts: {},
    status: "generating",
    ...(photoFile ? { photo: photoFile } : {}),
  };
  objects.set(id, obj);
  fs.mkdirSync(path.join(objectDir(id), "parts"), { recursive: true });
  if (photo && photoFile) fs.writeFileSync(path.join(objectDir(id), photoFile), photo.data);
  saveNow(obj);
  return obj;
}

/** Copies an object (plan, values and part GLBs) under a new id so it can be edited independently. */
export function cloneObject(src: StoredObject): StoredObject {
  const id = newId();
  const copy: StoredObject = JSON.parse(JSON.stringify(src));
  copy.id = id;
  copy.createdAt = Date.now();
  copy.updatedAt = Date.now();
  objects.set(id, copy);
  const from = path.join(objectDir(src.id), "parts");
  const to = path.join(objectDir(id), "parts");
  fs.mkdirSync(to, { recursive: true });
  for (const f of fs.existsSync(from) ? fs.readdirSync(from) : []) fs.copyFileSync(path.join(from, f), path.join(to, f));
  saveNow(copy);
  return copy;
}

export function getObject(id: string): StoredObject | null {
  const cached = objects.get(id);
  if (cached) return cached;
  let file: string;
  try {
    file = path.join(objectDir(id), "object.json");
  } catch {
    return null;
  }
  if (!fs.existsSync(file)) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(file, "utf8")) as StoredObject;
    if (obj.status === "generating") obj.status = obj.plan.parts.length ? "ready" : "failed";
    objects.set(id, obj);
    return obj;
  } catch {
    return null;
  }
}

function saveNow(obj: StoredObject) {
  const dir = objectDir(obj.id);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, "object.json.tmp");
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, path.join(dir, "object.json"));
}

/** Debounced persist. */
export function save(obj: StoredObject) {
  obj.updatedAt = Date.now();
  clearTimeout(saveTimers.get(obj.id));
  saveTimers.set(
    obj.id,
    setTimeout(() => {
      saveTimers.delete(obj.id);
      try {
        saveNow(obj);
      } catch (e) {
        console.error("[store] save failed", e);
      }
    }, 150),
  );
}

export function flushAll() {
  for (const [id, t] of saveTimers) {
    clearTimeout(t);
    const obj = objects.get(id);
    if (obj) saveNow(obj);
  }
  saveTimers.clear();
}

export function partUrl(objId: string, file: string): string {
  return `/assets/objects/${objId}/parts/${file}`;
}

export function partManifest(obj: StoredObject, partId: string): PartManifest | null {
  const part = obj.plan.parts.find((p) => p.id === partId);
  const stored = obj.parts[partId];
  if (!part || !stored) return null;
  const usage = paramUsage(obj.plan);
  const params = [...usage.affects.entries()].filter(([, set]) => set.has(partId)).map(([id]) => id);
  return {
    id: part.id,
    name: part.name,
    role: part.role,
    rev: stored.rev,
    glb: partUrl(obj.id, stored.file),
    color: part.color,
    finish: part.finish,
    mirror: part.mirror ?? null,
    pivot: stored.transform?.pivot as PartManifest["pivot"],
    move: stored.transform?.move as PartManifest["move"],
    rotate: stored.transform?.rotate as PartManifest["rotate"],
    scale: stored.transform?.scale as PartManifest["scale"],
    visible: stored.visible,
    on: part.on,
    xf: { pivot: part.pivot, move: part.move, rotate: part.rotate, scale: part.scale, on: part.on, ...(part.follow ? { follow: part.follow } : {}) },
    params,
    errors: stored.errors.length ? stored.errors : undefined,
  };
}

export function manifest(obj: StoredObject): ObjectManifest {
  const usage = paramUsage(obj.plan);
  const features: ObjectManifest["features"] = obj.plan.features.map((f: Feature) => ({
    ...f,
    status: obj.featureStatus?.[f.text],
  }));
  return {
    id: obj.id,
    rev: obj.rev,
    title: obj.plan.title,
    subject: obj.plan.subject,
    view: obj.plan.view,
    up: obj.plan.up ?? "y",
    features,
    ambiguity: obj.plan.ambiguity ?? null,
    params: obj.plan.params
      .filter((p) => usage.affects.has(p.id))
      .map((p) => ({ ...p, affects: [...(usage.affects.get(p.id) ?? [])], transformOnly: usage.transformOnly.has(p.id) })),
    values: obj.values,
    parts: obj.plan.parts.map((p) => partManifest(obj, p.id)).filter((p): p is PartManifest => !!p),
    sketch: { strokes: obj.strokes },
    clean: obj.plan.clean !== false,
    createdAt: obj.createdAt,
    style: obj.style ?? "sketch",
    look: obj.look ?? null,
  };
}

export interface StoredScene {
  id: string;
  createdAt: number;
  scene: unknown;
}

export const SCENES_DIR = path.join(env.dataDir, "scenes");

export function saveScene(scene: unknown): StoredScene {
  const id = newId();
  fs.mkdirSync(SCENES_DIR, { recursive: true });
  const rec: StoredScene = { id, createdAt: Date.now(), scene };
  fs.writeFileSync(path.join(SCENES_DIR, `${id}.json`), JSON.stringify(rec));
  return rec;
}

export function loadScene(id: string): StoredScene | null {
  if (!/^[A-Za-z0-9_-]{6,24}$/.test(id)) return null;
  const file = path.join(SCENES_DIR, `${id}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as StoredScene;
  } catch {
    return null;
  }
}
