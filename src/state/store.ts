import { create } from "zustand";
import { identityOf } from "./identity.ts";
import type { Ambiguity, Finish, ObjectManifest, PartManifest, Stroke } from "../../shared/plan.ts";
import { expandLinked, paramLinks } from "../../shared/links.ts";
import { repaintLook, type MotionChoice, type ObjectLook, type ObjectMotion, type PartMotion, type Style } from "../../shared/look.ts";
import { api, type GenerateEvent, type ParamInfo } from "../api.ts";

export type Stage = "reading" | "thinking" | "building" | "ready" | "failed";

export interface RawStroke {
  id: string;
  points: number[][];
  /** made with a shape tool (drawn crisp in the pad); the server sees ordinary points */
  shape?: string;
  /** what a line picked from a photo of a person is ("head", "left arm"); the vision model reads it */
  label?: string;
  /** a picked limb's thickness, pad pixels */
  width?: number;
}

/** Photos an object was picked from (JPEG data URLs), kept in memory only, never in localStorage. */
const photos = new Map<string, string>();

export interface SceneObject {
  key: string;
  id: string | null;
  status: "generating" | "ready" | "failed";
  stage: Stage;
  stageMessage: string;
  startedAt: number;
  readyMs?: number;
  firstPartMs?: number;
  title: string;
  subject: string;
  view: string;
  up: "y" | "z";
  features: ObjectManifest["features"];
  ambiguity: Ambiguity | null;
  parts: PartManifest[];
  params: ParamInfo[];
  values: Record<string, number>;
  /** normalized strokes (from the server) for the sketch thumbnail */
  strokes: Stroke[];
  /** the pad strokes, kept for retry and the source card */
  rawStrokes: RawStroke[];
  padSize: [number, number];
  hint?: string;
  position: [number, number];
  rotationY: number;
  scale: number;
  error?: string;
  remixing?: string;
  /** a second model is double-checking how the drawing was read */
  reviewing?: boolean;
  /** bumped when parts or parameters are added/removed (panels depend on it) */
  structure: number;
  /** "make it real" look; undefined or "sketch" = as built from the drawing */
  style?: Style;
  /** per-part real-world look and motion, once chosen */
  look?: ObjectLook | null;
  /** parts and the object play their motions */
  animate?: boolean;
  /** a look change is being built */
  styling?: Style;
  /** the person's own motion choices (anything missing follows the AI's pick) */
  motion?: MotionChoice;
}

export interface Selection {
  key: string;
  partIds: string[];
}

export interface Transform3 {
  position: [number, number];
  rotationY: number;
  scale: number;
}

type Command =
  | { t: "params"; key: string; before: Record<string, number>; after: Record<string, number> }
  | { t: "material"; key: string; partIds: string[]; before: { color: string; finish: Finish; look?: { color: string; material: string } }[]; after: { color?: string; finish?: Finish } }
  | { t: "transform"; key: string; before: Transform3; after: Transform3 }
  | { t: "add"; object: SceneObject; index: number }
  | { t: "remove"; object: SceneObject; index: number }
  /** a server-side structural edit (remix, Draw on it, part edit, look): undo restores a snapshot */
  | { t: "structure"; key: string; from: string; to: string }
  /** Redraw: the rebuilt object replaced the old one */
  | { t: "replace"; key: string; before: SceneObject; after: SceneObject };

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "error" | "success";
}

interface State {
  objects: SceneObject[];
  selection: Selection | null;
  hover: { key: string; partId: string } | null;
  drawOpen: boolean;
  drawFor: { replaceKey?: string; hint?: string; addTo?: string } | null;
  past: Command[];
  future: Command[];
  toasts: Toast[];
  readOnly: boolean;
  dragging: boolean;
  focusRequest: { key: string; n: number; smooth: boolean } | null;
  /** a zoom button or key was pressed: the camera moves in (1) or out (-1) */
  zoomRequest: { n: number; dir: 1 | -1 } | null;
  /** clean view: menus, object list and panels hidden */
  uiHidden: boolean;
  /** the object list shows thumbnails only */
  railCollapsed: boolean;
  /** the "Tap any part" hint was dismissed or has done its job */
  hintDismissed: boolean;
  /** move / rotate / scale handle on the selected part */
  gizmo: "translate" | "rotate" | "scale" | null;
}

const UI_KEY = "inkform.ui.v1";
function loadUi(): Pick<State, "railCollapsed" | "hintDismissed"> {
  try {
    const v = JSON.parse(localStorage.getItem(UI_KEY) ?? "{}") as Partial<State>;
    return { railCollapsed: v.railCollapsed === true, hintDismissed: v.hintDismissed === true };
  } catch {
    return { railCollapsed: false, hintDismissed: false };
  }
}

const LS_KEY = "inkform.scene.v1";
let toastId = 1;
const newKey = () => Math.random().toString(36).slice(2, 10);

export const useStore = create<State>(() => ({
  objects: [],
  selection: null,
  hover: null,
  drawOpen: true,
  drawFor: null,
  past: [],
  future: [],
  toasts: [],
  readOnly: false,
  dragging: false,
  focusRequest: null,
  zoomRequest: null,
  uiHidden: false,
  gizmo: null,
  ...loadUi(),
}));

const set = useStore.setState;
const get = useStore.getState;

function saveUi() {
  const { railCollapsed, hintDismissed } = get();
  try {
    localStorage.setItem(UI_KEY, JSON.stringify({ railCollapsed, hintDismissed }));
  } catch {
    /* private mode */
  }
}

export function setUiHidden(v: boolean) {
  set({ uiHidden: v });
}

export function setRailCollapsed(v: boolean) {
  set({ railCollapsed: v });
  saveUi();
}

export function dismissHint() {
  if (get().hintDismissed) return;
  set({ hintDismissed: true });
  saveUi();
}

export function getObject(key: string): SceneObject | undefined {
  return get().objects.find((o) => o.key === key);
}

function patch(key: string, fn: (o: SceneObject) => Partial<SceneObject>) {
  set((s) => ({ objects: s.objects.map((o) => (o.key === key ? { ...o, ...fn(o) } : o)) }));
}

export function toast(text: string, tone: Toast["tone"] = "info") {
  const id = toastId++;
  set((s) => ({ toasts: [...s.toasts.slice(-2), { id, text, tone }] }));
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), tone === "error" ? 6000 : 3200);
}

function record(cmd: Command) {
  set((s) => ({ past: [...s.past.slice(-99), cmd], future: [] }));
  persist();
}

// ------------------------------------------------------------------ placement

/** Approximate footprint radius used to place new objects side by side. */
function footprint(o: SceneObject) {
  return 1.25 * o.scale;
}

function nextSlot(): [number, number] {
  const objs = get().objects.filter((o) => o.status !== "failed");
  if (objs.length === 0) return [0, 0];
  const maxX = Math.max(...objs.map((o) => o.position[0] + footprint(o)));
  return [maxX + 1.4, 0];
}

// ------------------------------------------------------------------ generation

function applyManifest(key: string, m: ObjectManifest) {
  patch(key, (o) => ({
    id: m.id,
    title: m.title,
    subject: m.subject,
    view: m.view,
    up: m.up,
    features: m.features,
    ambiguity: m.ambiguity ?? null,
    parts: m.parts,
    params: m.params,
    values: { ...m.values, ...pickKnown(o.values, m.params) },
    strokes: m.sketch.strokes,
    structure: o.structure + 1,
    style: m.style ?? o.style ?? "sketch",
    look: m.look ?? o.look ?? null,
  }));
}

function pickKnown(values: Record<string, number>, params: ParamInfo[]) {
  const out: Record<string, number> = {};
  for (const p of params) if (p.id in values) out[p.id] = values[p.id]!;
  return out;
}

export async function generate(rawStrokes: RawStroke[], padSize: [number, number], opts: { replaceKey?: string; hint?: string; photo?: string } = {}) {
  const replacing = opts.replaceKey ? getObject(opts.replaceKey) : undefined;
  const key = replacing?.key ?? newKey();
  if (opts.photo) photos.set(key, opts.photo);
  const photo = opts.photo ?? photos.get(key);
  const base: SceneObject = {
    key,
    id: null,
    status: "generating",
    stage: "reading",
    stageMessage: "Reading your drawing",
    startedAt: performance.now(),
    title: "",
    subject: "",
    view: "side",
    up: "y",
    features: [],
    ambiguity: null,
    parts: [],
    params: [],
    values: {},
    strokes: [],
    rawStrokes,
    padSize,
    hint: opts.hint,
    position: replacing?.position ?? nextSlot(),
    rotationY: replacing?.rotationY ?? 0,
    scale: replacing?.scale ?? 1,
    structure: 0,
  };
  if (replacing) set((s) => ({ objects: s.objects.map((o) => (o.key === key ? base : o)) }));
  else set((s) => ({ objects: [...s.objects, base] }));
  set({ selection: null, drawOpen: false, drawFor: null });
  requestFocus(key);
  try {
    for await (const e of api.generate(rawStrokes.map((s) => ({ id: s.id, points: s.points, ...(s.label ? { label: s.label } : {}), ...(s.width ? { width: s.width } : {}) })), opts.hint, photo)) {
      handleEvent(key, e);
    }
    const o = getObject(key);
    if (o && o.status === "generating") {
      throw new Error("The connection closed before the model finished. Your drawing is safe.");
    }
    patch(key, () => ({ reviewing: false }));
    const done = getObject(key);
    if (done?.status === "ready" && !replacing) record({ t: "add", object: done, index: get().objects.findIndex((x) => x.key === key) });
    if (done?.status === "ready" && replacing) record({ t: "replace", key, before: replacing, after: done });
    if (done?.status === "failed" && replacing) keepOld(key, replacing, done.error);
  } catch (err) {
    const cur = getObject(key);
    // a dropped connection after the object is ready only loses the second opinion
    if (cur?.status === "ready") patch(key, () => ({ reviewing: false }));
    else if (replacing) keepOld(key, replacing, (err as Error).message);
    else patch(key, () => ({ status: "failed", stage: "failed", error: (err as Error).message, reviewing: false }));
  }
  persist();
}

/** A failed Redraw never loses the object: the previous version comes back. */
function keepOld(key: string, old: SceneObject, error?: string) {
  set((s) => ({ objects: s.objects.map((o) => (o.key === key ? old : o)) }));
  toast(`Couldn't rebuild that drawing, so your previous version is back. ${error ?? ""}`.trim(), "error");
}

function handleEvent(key: string, e: GenerateEvent) {
  switch (e.type) {
    case "object":
      patch(key, () => ({ id: e.id }));
      break;
    case "status":
      patch(key, () => ({ stage: e.stage, stageMessage: e.message }));
      break;
    case "interpretation":
      patch(key, () => ({ title: e.title, subject: e.subject, view: e.view, up: e.view === "top" ? "z" : "y", features: e.features, ambiguity: e.ambiguity ?? null }));
      break;
    case "part":
      patch(key, (o) => ({
        parts: [...o.parts.filter((p) => p.id !== e.part.id), e.part],
        params: e.params,
        values: { ...e.values, ...pickKnown(o.values, e.params) },
        firstPartMs: o.firstPartMs ?? Math.round(performance.now() - o.startedAt),
        structure: o.structure + 1,
      }));
      break;
    case "manifest":
      applyManifest(key, e.manifest);
      patch(key, (o) => ({ status: "ready", stage: "ready", readyMs: Math.round(performance.now() - o.startedAt), reviewing: !o.hint }));
      break;
    case "ambiguity":
      patch(key, () => ({ ambiguity: e.ambiguity }));
      break;
    case "error":
      patch(key, () => ({ status: "failed", stage: "failed", error: e.message }));
      break;
  }
}

export function retry(key: string) {
  const o = getObject(key);
  if (!o) return;
  void generate(o.rawStrokes, o.padSize, { replaceKey: key, hint: o.hint });
}

export function chooseInterpretation(key: string, option: { label: string; description: string }) {
  const o = getObject(key);
  if (!o) return;
  void generate(o.rawStrokes, o.padSize, { replaceKey: key, hint: `It is ${option.label}: ${option.description}` });
}

// ------------------------------------------------------------------ selection

export function select(key: string, partIds: string[]) {
  set((s) => ({ selection: { key, partIds }, gizmo: partIds.length === 1 ? s.gizmo : null }));
  if (partIds.length) dismissHint();
  // Move / Turn / Size stays on when you pick another part: that part needs its own handle controls
  const mode = get().gizmo;
  if (mode && partIds.length === 1) void setGizmo(key, partIds[0]!, mode);
}
/** Shows the move / rotate / scale handle on a part (its hidden controls are added on first use). */
export async function setGizmo(key: string, partId: string, mode: State["gizmo"]) {
  const o = getObject(key);
  if (!o?.id) return;
  // a fill (coffee in a mug) moves with its container and has no handle controls of its own
  const follows = !!o.parts.find((p) => p.id === partId)?.xf?.follow;
  if (mode && !follows && !o.params.some((p) => p.id === `${partId}__ux`)) {
    try {
      const res = await api.partEdit(o.id, partId, "gizmo");
      applyManifest(key, res.manifest);
    } catch (err) {
      toast((err as Error).message, "error");
      return;
    }
  }
  set({ gizmo: mode });
}

export function clearSelection() {
  set({ selection: null, gizmo: null });
}
export function requestFocus(key: string, smooth = true) {
  set((s) => ({ focusRequest: { key, n: (s.focusRequest?.n ?? 0) + 1, smooth } }));
}
/** Moves a part by a small step in the drawing's frame (arrow keys with Move on); one undo step each. */
export function nudgePart(key: string, partId: string, delta: [number, number, number]) {
  const o = getObject(key);
  if (!o || !o.params.some((p) => p.id === `${partId}__ux`)) return;
  const before = Object.fromEntries(["ux", "uy", "uz"].map((k) => [`${partId}__${k}`, o.values[`${partId}__${k}`] ?? 0]));
  const after = Object.fromEntries(["ux", "uy", "uz"].map((k, i) => [`${partId}__${k}`, before[`${partId}__${k}`]! + delta[i]!]));
  commitParams(key, before, after);
}
/** Moves the camera closer (1) or further away (-1), like the mouse wheel. */
export function zoomCamera(dir: 1 | -1) {
  set((s) => ({ zoomRequest: { n: (s.zoomRequest?.n ?? 0) + 1, dir } }));
}

// ------------------------------------------------------------------ parameters

interface SyncState {
  pending: Record<string, number> | null;
  inflight: boolean;
  seq: number;
}
const sync = new Map<string, SyncState>();

function syncState(key: string): SyncState {
  let s = sync.get(key);
  if (!s) {
    s = { pending: null, inflight: false, seq: 0 };
    sync.set(key, s);
  }
  return s;
}

/** Sends parameter values to Blender, one request at a time, newest values only. */
function pushParams(key: string, values: Record<string, number>) {
  const st = syncState(key);
  st.pending = { ...(st.pending ?? {}), ...values };
  if (st.inflight) return;
  const loop = async () => {
    while (st.pending) {
      const o = getObject(key);
      if (!o?.id) return;
      const send = st.pending;
      st.pending = null;
      st.inflight = true;
      const seq = ++st.seq;
      try {
        const res = await api.params(o.id, send, seq);
        // Requests run one at a time, so responses arrive in order: each one is
        // at least as new as what is on screen, and a later one overrides it.
        if (res.parts.length) {
          patch(key, (cur) => ({
            parts: cur.parts.map((p) => {
              const np = res.parts.find((q) => q.id === p.id);
              return np ? { ...np, color: p.color, finish: p.finish } : p;
            }),
          }));
        }
      } catch (err) {
        toast((err as Error).message, "error");
      } finally {
        st.inflight = false;
      }
    }
  };
  void loop();
}

/** Values for repeated parts follow each other (all four legs, both wings). */
function linked(o: SceneObject, values: Record<string, number>): Record<string, number> {
  return expandLinked(values, paramLinks(o.parts, o.params.map((p) => p.id)));
}

/** Live change while dragging: instant locally, Blender rebuild throttled. */
export function previewParams(key: string, raw: Record<string, number>) {
  const cur = getObject(key);
  const values = cur ? linked(cur, raw) : raw;
  patch(key, (o) => ({ values: { ...o.values, ...clampValues(o.params, values) } }));
  const o = getObject(key);
  if (!o) return;
  const geometry = Object.keys(values).filter((id) => !o.params.find((p) => p.id === id)?.transformOnly);
  if (geometry.length) throttledPush(key);
}

const pushTimers = new Map<string, number>();
function throttledPush(key: string) {
  if (pushTimers.has(key)) return;
  pushTimers.set(
    key,
    window.setTimeout(() => {
      pushTimers.delete(key);
      const o = getObject(key);
      if (o) pushParams(key, o.values);
    }, 70),
  );
}

function clampValues(params: ParamInfo[], values: Record<string, number>) {
  const out: Record<string, number> = {};
  for (const [id, v] of Object.entries(values)) {
    const p = params.find((q) => q.id === id);
    if (!p || !Number.isFinite(v)) continue;
    let x = Math.min(Math.max(v, p.min), p.max);
    if (p.kind === "count" || p.kind === "toggle") x = Math.round(x);
    out[id] = x;
  }
  return out;
}

/** Commits an edit (end of drag, preset, undo...) and records it for undo. */
export function commitParams(key: string, rawBefore: Record<string, number>, rawAfter: Record<string, number>, recordIt = true) {
  const o = getObject(key);
  if (!o) return;
  const before = linked(o, rawBefore);
  const clean = clampValues(o.params, linked(o, rawAfter));
  patch(key, (cur) => ({ values: { ...cur.values, ...clean } }));
  pushParams(key, clean);
  const changed = Object.keys(clean).some((k) => clean[k] !== before[k]);
  if (recordIt && changed) record({ t: "params", key, before, after: clean });
  persist();
}

export function applyPreset(key: string, values: Record<string, number>) {
  const o = getObject(key);
  if (!o) return;
  const known = clampValues(o.params, values);
  if (Object.keys(known).length === 0) return;
  const before = Object.fromEntries(Object.keys(known).map((k) => [k, o.values[k] ?? 0]));
  commitParams(key, before, known);
}

export function resetParams(key: string, ids: string[]) {
  const o = getObject(key);
  if (!o) return;
  const before = Object.fromEntries(ids.map((k) => [k, o.values[k] ?? 0]));
  const after = Object.fromEntries(ids.map((k) => [k, o.params.find((p) => p.id === k)?.value ?? 1]));
  commitParams(key, before, after);
}

// ------------------------------------------------------------------ materials

export function setMaterial(key: string, partIds: string[], change: { color?: string; finish?: Finish }, recordIt = true) {
  const o = getObject(key);
  if (!o?.id) return;
  const ids = partIds.length ? partIds : o.parts.map((p) => p.id);
  const before = ids.map((id) => {
    const p = o.parts.find((q) => q.id === id)!;
    const l = o.look?.parts[id];
    return { color: p.color, finish: p.finish, ...(l ? { look: { color: l.color, material: l.material } } : {}) };
  });
  patch(key, (cur) => ({
    parts: cur.parts.map((p) => (ids.includes(p.id) ? { ...p, ...(change.color ? { color: change.color } : {}), ...(change.finish ? { finish: change.finish } : {}) } : p)),
    // with a look on, the look's colour is what shows: it follows the paint
    look: repaintLook(cur.look, ids, change),
  }));
  if (recordIt) record({ t: "material", key, partIds: ids, before, after: change });
  api.material(o.id, ids, change.color, change.finish).catch((err) => toast((err as Error).message, "error"));
  persist();
}

function restoreMaterials(key: string, partIds: string[], before: { color: string; finish: Finish; look?: { color: string; material: string } }[]) {
  const o = getObject(key);
  if (!o?.id) return;
  partIds.forEach((id, i) => {
    const b = before[i]!;
    patch(key, (cur) => ({
      parts: cur.parts.map((p) => (p.id === id ? { ...p, color: b.color, finish: b.finish } : p)),
      look: b.look ? repaintLook(cur.look, [id], { color: b.look.color, material: b.look.material }) : cur.look,
    }));
    api.material(o.id!, [id], b.color, b.finish, b.look).catch(() => {});
  });
}

// ------------------------------------------------------------------ object transforms

export function transformOf(o: SceneObject): Transform3 {
  return { position: [...o.position] as [number, number], rotationY: o.rotationY, scale: o.scale };
}

export function previewTransform(key: string, t: Partial<Transform3>) {
  patch(key, () => t);
}

export function commitTransform(key: string, before: Transform3) {
  const o = getObject(key);
  if (!o) return;
  const after = transformOf(o);
  if (JSON.stringify(after) !== JSON.stringify(before)) record({ t: "transform", key, before, after });
  persist();
}

export function rotateObject(key: string, deltaDeg: number) {
  const o = getObject(key);
  if (!o) return;
  const before = transformOf(o);
  patch(key, (cur) => ({ rotationY: cur.rotationY + (deltaDeg * Math.PI) / 180 }));
  commitTransform(key, before);
}

export function scaleObject(key: string, factor: number) {
  const o = getObject(key);
  if (!o) return;
  const before = transformOf(o);
  patch(key, (cur) => ({ scale: Math.min(Math.max(cur.scale * factor, 0.2), 5) }));
  commitTransform(key, before);
}

// ------------------------------------------------------------------ add / remove / duplicate

export function removeObject(key: string) {
  const index = get().objects.findIndex((o) => o.key === key);
  const o = get().objects[index];
  if (!o) return;
  set((s) => ({ objects: s.objects.filter((x) => x.key !== key), selection: s.selection?.key === key ? null : s.selection }));
  if (o.status === "ready") {
    record({ t: "remove", object: o, index });
    toast(`Deleted ${o.title || "the object"} · ⌘Z to undo`, "success");
  }
  persist();
}

export async function duplicateObject(key: string) {
  const o = getObject(key);
  if (!o?.id || o.status !== "ready") return;
  try {
    const { manifest } = await api.clone(o.id);
    const copy: SceneObject = {
      ...o,
      key: newKey(),
      id: manifest.id,
      parts: manifest.parts.map((p) => ({ ...p, color: o.parts.find((q) => q.id === p.id)?.color ?? p.color, finish: o.parts.find((q) => q.id === p.id)?.finish ?? p.finish })),
      position: [o.position[0] + footprint(o) * 1.6, o.position[1] + 0.4],
    };
    set((s) => ({ objects: [...s.objects, copy], selection: { key: copy.key, partIds: [] } }));
    record({ t: "add", object: copy, index: get().objects.length - 1 });
    toast(`Duplicated ${o.title || "object"}`, "success");
  } catch (err) {
    toast((err as Error).message, "error");
  }
}

// ------------------------------------------------------------------ remix

export async function remix(key: string, instruction: string, partIds: string[]) {
  const o = getObject(key);
  if (!o?.id || o.remixing) return;
  // "it's a fan": a correction of what was drawn, not an edit
  const what = identityOf(instruction);
  if (what && partIds.length === 1) return makeReal(key, partIds[0]!, what);
  if (what && !partIds.length) return reinterpret(key, what);
  await runEdit(key, instruction, api.remix(o.id, instruction, partIds));
}

/** Reads the same drawing again as what the person says it is (undoable, like "Did I read that right?"). */
export function reinterpret(key: string, what: string) {
  const o = getObject(key);
  if (!o) return;
  const thing = /^(?:a|an|the)\s/i.test(what) ? what : `a ${what}`;
  const noun = thing.replace(/^(?:a|an|the)\s+/i, "");
  toast(`Reading your drawing again as ${thing}`, "info");
  void generate(o.rawStrokes, o.padSize, {
    replaceKey: key,
    hint: `It is ${thing}, not what you first read. Build it as ${thing}: name it so, give it the parts, proportions and colours of a real ${noun}, and add the few parts a ${noun} can't be recognised without.`,
  });
}

/**
 * Real shape: rebuild one part the way the real thing is made (a keyboard lying flat with rows
 * of keys), from a reference of the real object; pieces drawn on it are folded in. Undoable.
 */
export async function makeReal(key: string, partId: string, hint?: string) {
  const o = getObject(key);
  if (!o?.id || o.remixing) return;
  const name = (hint?.trim() || o.parts.find((p) => p.id === partId)?.name || "part").toLowerCase();
  await runEdit(key, `Looking at real ${name}s…`, api.real(o.id, partId, hint?.trim() || undefined), partId);
}

/** Draw on it: new lines (in the object's drawing coordinates) become new parts. */
export async function addDrawing(key: string, strokes: [number, number][][]) {
  const o = getObject(key);
  if (!o?.id || o.remixing || !strokes.length) return;
  await runEdit(key, "Adding what you drew", api.addon(o.id, strokes));
}

async function runEdit(key: string, label: string, stream: AsyncGenerator<GenerateEvent>, keepSelected?: string) {
  const o = getObject(key);
  if (!o) return;
  patch(key, () => ({ remixing: label }));
  let reread: { what: string; part?: string } | null = null;
  try {
    for await (const e of stream) {
      if (e.type === "reinterpret") {
        reread = { what: e.what, part: e.part };
      } else if (reread && e.type === "snap") {
        // nothing changed: no undo step
      } else if (e.type === "status") {
        if (e.message) patch(key, () => ({ remixing: `${e.message}…` }));
      } else if (e.type === "remove") {
        patch(key, (cur) => ({ parts: cur.parts.filter((p) => !e.ids.includes(p.id)), structure: cur.structure + 1 }));
        set((s) => (s.selection?.key === key ? { selection: { key, partIds: s.selection.partIds.filter((id) => !e.ids.includes(id)) } } : {}));
      } else if (e.type === "part") {
        patch(key, (cur) => ({
          parts: cur.parts.some((p) => p.id === e.part.id) ? cur.parts.map((p) => (p.id === e.part.id ? e.part : p)) : [...cur.parts, e.part],
          params: e.params,
          values: { ...e.values, ...pickKnown(cur.values, e.params) },
          structure: cur.structure + 1,
        }));
      } else if (e.type === "done") {
        applyManifest(key, e.manifest);
        toast(e.summary, "success");
        const added = e.manifest.parts.filter((p) => !o.parts.some((q) => q.id === p.id));
        if (keepSelected && e.manifest.parts.some((p) => p.id === keepSelected)) select(key, [keepSelected]);
        else if (added[0]) select(key, [added[0].id]);
      } else if (e.type === "snap") {
        record({ t: "structure", key, from: e.from, to: e.to });
      } else if (e.type === "error") {
        toast(e.message, "error");
      }
    }
  } catch (err) {
    toast((err as Error).message, "error");
  } finally {
    patch(key, () => ({ remixing: undefined }));
    persist();
  }
  if (reread) {
    const { what, part } = reread;
    if (part) void makeReal(key, part, what);
    else reinterpret(key, what);
  }
}

// ------------------------------------------------------------------ part edits

export type PartOp = "delete" | "hide" | "show" | "duplicate" | "mirror" | "match";

const OP_LABEL: Record<PartOp, string> = {
  delete: "Deleting",
  hide: "Hiding",
  show: "Showing",
  duplicate: "Copying",
  mirror: "Mirroring",
  match: "Copying the shape",
};

/** Delete, hide, show, duplicate, mirror or match a part; always undoable. */
export async function editPart(key: string, partId: string, op: PartOp, from?: string) {
  const o = getObject(key);
  if (!o?.id || o.remixing) return;
  const name = o.parts.find((p) => p.id === partId)?.name ?? "part";
  patch(key, () => ({ remixing: `${OP_LABEL[op]} ${name.toLowerCase()}…` }));
  try {
    const res = await api.partEdit(o.id, partId, op, from);
    applyManifest(key, res.manifest);
    record({ t: "structure", key, from: res.snap.from, to: res.snap.to });
    if (op === "delete") {
      select(key, []);
      toast(`Deleted ${name.toLowerCase()} · ⌘Z to undo`, "success");
    } else if (res.select) select(key, [res.select]);
  } catch (err) {
    toast((err as Error).message, "error");
  } finally {
    patch(key, () => ({ remixing: undefined }));
    persist();
  }
}

async function restoreSnap(key: string, snap: string) {
  const o = getObject(key);
  if (!o?.id) return;
  patch(key, () => ({ remixing: "Undoing…" }));
  try {
    const res = await api.revert(o.id, snap);
    applyManifest(key, res.manifest);
    set((s) => (s.selection?.key === key ? { selection: { key, partIds: s.selection.partIds.filter((id) => res.manifest.parts.some((p) => p.id === id)) } } : {}));
  } catch (err) {
    toast((err as Error).message, "error");
  } finally {
    patch(key, () => ({ remixing: undefined }));
    persist();
  }
}

// ------------------------------------------------------------------ make it real

/** Switches an object's look; Real and Low-poly are rebuilt in Blender. */
export async function setStyle(key: string, style: Style) {
  const o = getObject(key);
  if (!o?.id || o.styling || (o.style ?? "sketch") === style) return;
  patch(key, () => ({ styling: style }));
  try {
    const res = await api.look(o.id, style, false);
    applyManifest(key, res.manifest);
    patch(key, () => ({ style }));
    record({ t: "structure", key, from: res.snap.from, to: res.snap.to });
  } catch (err) {
    toast((err as Error).message, "error");
  } finally {
    patch(key, () => ({ styling: undefined }));
    persist();
  }
}

/** Plays (or stops) the object's motions: spinning wheels, swaying leaves, a plane in flight. */
export async function setAnimate(key: string, on: boolean) {
  const o = getObject(key);
  if (!o?.id) return;
  if (on && !o.look) {
    patch(key, () => ({ styling: o.style ?? "sketch" }));
    try {
      const res = await api.look(o.id, o.style ?? "sketch", true);
      applyManifest(key, res.manifest);
    } catch (err) {
      toast((err as Error).message, "error");
      return;
    } finally {
      patch(key, () => ({ styling: undefined }));
    }
  }
  patch(key, () => ({ animate: on }));
  persist();
}

/** Picks the whole object's motion ("auto" = the AI's choice) and starts playing. */
export async function setObjectMotion(key: string, kind: ObjectMotion | "auto") {
  const o = getObject(key);
  if (!o) return;
  patch(key, (cur) => {
    const motion: MotionChoice = { ...(cur.motion ?? {}) };
    if (kind === "auto") delete motion.object;
    else motion.object = kind;
    return { motion };
  });
  if (kind === "auto" && !o.look) await setAnimate(key, true);
  else patch(key, () => ({ animate: true }));
  persist();
}

/** Picks one part's motion ("auto" = the AI's choice). */
export async function setPartMotion(key: string, partId: string, change: Partial<PartMotion> | "auto") {
  const o = getObject(key);
  if (!o) return;
  patch(key, (cur) => {
    const parts = { ...(cur.motion?.parts ?? {}) };
    if (change === "auto") delete parts[partId];
    else parts[partId] = { ...(parts[partId] ?? {}), ...change };
    return { motion: { ...(cur.motion ?? {}), parts } };
  });
  if (change === "auto" && !o.look) await setAnimate(key, true);
  else patch(key, () => ({ animate: true }));
  persist();
}

export function setMotionSpeed(key: string, speed: number) {
  patch(key, (cur) => ({ motion: { ...(cur.motion ?? {}), speed: Math.min(Math.max(speed, 0.25), 3) } }));
  persist();
}

// ------------------------------------------------------------------ undo / redo

function apply(cmd: Command, dir: "undo" | "redo") {
  switch (cmd.t) {
    case "params": {
      const values = dir === "undo" ? cmd.before : cmd.after;
      commitParams(cmd.key, {}, values, false);
      break;
    }
    case "material":
      if (dir === "undo") restoreMaterials(cmd.key, cmd.partIds, cmd.before);
      else setMaterial(cmd.key, cmd.partIds, cmd.after, false);
      break;
    case "transform": {
      const t = dir === "undo" ? cmd.before : cmd.after;
      patch(cmd.key, () => ({ position: [...t.position] as [number, number], rotationY: t.rotationY, scale: t.scale }));
      break;
    }
    case "add":
      if (dir === "undo") set((s) => ({ objects: s.objects.filter((o) => o.key !== cmd.object.key), selection: s.selection?.key === cmd.object.key ? null : s.selection }));
      else set((s) => ({ objects: insertAt(s.objects, cmd.object, cmd.index) }));
      break;
    case "remove":
      if (dir === "undo") set((s) => ({ objects: insertAt(s.objects, cmd.object, cmd.index) }));
      else set((s) => ({ objects: s.objects.filter((o) => o.key !== cmd.object.key) }));
      break;
    case "structure":
      void restoreSnap(cmd.key, dir === "undo" ? cmd.from : cmd.to);
      break;
    case "replace": {
      const o = dir === "undo" ? cmd.before : cmd.after;
      set((s) => ({ objects: s.objects.map((x) => (x.key === cmd.key ? o : x)) }));
      break;
    }
  }
}

function insertAt(list: SceneObject[], o: SceneObject, index: number) {
  const out = list.filter((x) => x.key !== o.key);
  out.splice(Math.min(index, out.length), 0, o);
  return out;
}

export function undo() {
  const cmd = get().past.at(-1);
  if (!cmd) return;
  set((s) => ({ past: s.past.slice(0, -1), future: [...s.future, cmd] }));
  apply(cmd, "undo");
  persist();
}

export function redo() {
  const cmd = get().future.at(-1);
  if (!cmd) return;
  set((s) => ({ future: s.future.slice(0, -1), past: [...s.past, cmd] }));
  apply(cmd, "redo");
  persist();
}

// ------------------------------------------------------------------ drawing pad

export function openDraw(opts: { replaceKey?: string; hint?: string; addTo?: string } = {}) {
  set({ drawOpen: true, drawFor: opts });
}
export function closeDraw() {
  if (get().objects.length === 0) return;
  set({ drawOpen: false, drawFor: null });
}

// ------------------------------------------------------------------ persistence

let persistTimer: number | undefined;
export function persist() {
  if (get().readOnly) return;
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    const objects = get().objects.map((o) => ({ ...o, remixing: undefined, reviewing: false }));
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({ v: 1, objects }));
    } catch {
      /* storage full or unavailable */
    }
  }, 250);
}

/** Takes the server's copy of a ready object when its parts differ from the copy this page saved. */
async function refreshFromServer(saved: SceneObject) {
  const sig = (parts: SceneObject["parts"]) =>
    JSON.stringify(parts.map((p) => [p.id, p.glb, p.pivot, p.move, p.rotate, p.scale, p.visible, p.color, p.finish]));
  try {
    const res = await api.object(saved.id!);
    const cur = getObject(saved.key);
    // gone, or an edit made meanwhile already brought the server's copy
    if (res.status !== "ready" || !cur || cur.parts !== saved.parts) return;
    if (sig(cur.parts) === sig(res.manifest.parts)) return;
    applyManifest(saved.key, res.manifest);
    persist();
  } catch {
    /* offline or removed: keep the copy this page has */
  }
}

export async function restoreLocal(): Promise<boolean> {
  let saved: { objects?: SceneObject[] } | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(LS_KEY) ?? "null");
  } catch {
    saved = null;
  }
  const objects = (saved?.objects ?? []).filter((o) => o && o.key && Array.isArray(o.rawStrokes));
  if (!objects.length) return false;
  set({ objects: objects.map((o) => ({ ...o, startedAt: performance.now() })), drawOpen: false });
  // the server may have rebuilt parts since this page saved its copy (a fix run on stored objects, another tab)
  for (const o of objects) if (o.status === "ready" && o.id) void refreshFromServer(o);
  // reconcile anything that was still generating when the page closed
  for (const o of objects) {
    if (o.status !== "generating") continue;
    if (!o.id) {
      patch(o.key, () => ({ status: "failed", stage: "failed", error: "The page closed before this finished. Your drawing is safe." }));
      continue;
    }
    try {
      const res = await api.object(o.id);
      if (res.status === "ready") {
        applyManifest(o.key, res.manifest);
        patch(o.key, () => ({ status: "ready", stage: "ready" }));
      } else {
        patch(o.key, () => ({ status: "failed", stage: "failed", error: res.error ?? "This one didn't finish. Your drawing is safe." }));
      }
    } catch {
      patch(o.key, () => ({ status: "failed", stage: "failed", error: "This one didn't finish. Your drawing is safe." }));
    }
  }
  return true;
}

export function clearScene() {
  set({ objects: [], selection: null, past: [], future: [], drawOpen: true, drawFor: null });
  localStorage.removeItem(LS_KEY);
}

// ------------------------------------------------------------------ sharing

export async function shareScene(): Promise<string> {
  const objects = get()
    .objects.filter((o) => o.status === "ready")
    .map((o) => ({ ...o, remixing: undefined, rawStrokes: o.rawStrokes }));
  const { id } = await api.saveScene({ v: 1, objects });
  return `${location.origin}/?scene=${id}`;
}

export async function loadSharedScene(id: string) {
  const rec = await api.loadScene(id);
  const scene = rec.scene as { objects?: SceneObject[] };
  set({ objects: (scene.objects ?? []).map((o) => ({ ...o, startedAt: performance.now() })), readOnly: true, drawOpen: false, selection: null });
}

export function setDragging(v: boolean) {
  set({ dragging: v });
}

export function setHover(h: State["hover"]) {
  const cur = get().hover;
  if (cur?.key === h?.key && cur?.partId === h?.partId) return;
  set({ hover: h });
}
