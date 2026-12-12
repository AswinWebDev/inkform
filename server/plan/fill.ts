/**
 * Things that fill a container: coffee in a mug, soup in a bowl, water in a glass, soil in a
 * pot. A model writes them with its own numbers ("Add coffee surface inside mug": a disc, a
 * flat ellipsoid, sometimes a square slab), sized from the drawn box rather than the cup's real
 * inside, so they poke through the walls or float above the rim, and their only control was
 * "Size", which made them wider.
 *
 * Here the compiler replaces those numbers with a shape made from the container itself: the
 * solid inside its real inner wall (the cup's own lathe profile, kept the wall's thickness plus
 * a hair away from it), from its floor up to a surface height. The surface height is the part's
 * one control, "Fill level", wired here (never by the model) and clamped between the bottom and
 * the rim. The fill takes its container's whole transform (`follow`), so making the mug wider,
 * taller or moving it carries the coffee along, still inside. Only numbers reach Blender.
 */
import type { ArraySpec, Num, Part, Shape, Vec3 } from "../../shared/plan.ts";
import type { Recipe } from "../../shared/recipe.ts";
import type { Pt } from "../../shared/geometry.ts";
import { resolveShapes } from "./resolve.ts";
import { FLOAT_WORDS, sampleShape } from "./touch.ts";
import { nameWords, sticksByName } from "./stick.ts";

/** what fills a container: drinks, food you pour, earth */
const FILL_WORDS = [
  "liquid", "fluid", "water", "coffee", "tea", "milk", "juice", "soup", "broth", "stew", "drink", "beverage", "wine", "beer",
  "ale", "cider", "soda", "cola", "lemonade", "cocoa", "chocolate", "latte", "espresso", "cappuccino", "mocha", "matcha",
  "chai", "potion", "sauce", "gravy", "syrup", "honey", "oil", "ink", "paint", "punch", "smoothie", "milkshake", "shake",
  "slush", "lava", "soil", "dirt", "earth", "compost", "sand", "gravel", "mud", "grain", "rice", "cereal", "porridge",
  "oatmeal", "custard", "pudding", "yogurt", "yoghurt", "jam", "batter", "filling", "fill", "content", "foam", "froth",
  "whiskey", "whisky", "vodka", "cocktail", "martini", "margarita", "sake", "brew", "puree", "slime", "goo", "acid",
];
/** names that say what part of the fill it is, not what it is made of ("Surface": its role says "coffee surface") */
const GENERIC_WORDS = ["surface", "top", "layer", "level", "inside", "interior", "content", "fill", "filling", "liquid", "fluid"];
/** a thing in, on or near a drink, not the drink ("Coffee beans", "Tea bag", "Ice cubes", "Coffee cup") */
const THING_WORDS = [
  "bean", "bag", "teabag", "stain", "ring", "drip", "drop", "droplet", "splash", "spill", "puddle", "stream", "pour", "label",
  "logo", "sticker", "text", "sign", "handle", "lid", "spoon", "straw", "stirrer", "maker", "machine", "carton", "ice", "cube",
  "leaf", "art", "slice", "wedge", "garnish", "umbrella", "cherry", "olive", "mint", "marshmallow", "biscuit", "cookie",
  "castle", "shovel", "spade", "plant", "flower", "seed", "stone", "rock", "fish", "duck", "boat", "wave",
];
/** what a fill can sit in */
const CONTAINER_WORDS = [
  "cup", "teacup", "mug", "glass", "tumbler", "goblet", "chalice", "beaker", "flask", "bowl", "pot", "flowerpot", "planter",
  "vase", "jar", "bucket", "pail", "tub", "bathtub", "tank", "aquarium", "fishbowl", "basin", "sink", "pool", "pond",
  "cauldron", "kettle", "teapot", "pitcher", "jug", "carafe", "decanter", "bottle", "can", "tin", "canister", "barrel",
  "cask", "vat", "bin", "trough", "tray", "dish", "pan", "saucepan", "skillet", "wok", "crock", "urn", "container",
  "vessel", "thermos", "box", "crate", "sandbox", "chest", "well", "fountain", "birdbath",
];

/** Wall of a container the compiler hollows (drawing units; a mug is ~1.4 wide). */
export const VESSEL_WALL = 0.025;

/** Whether a recipe is something that fills a container (by what it's called). */
export function isFillRecipe(rc: Pick<Recipe, "make" | "strokes" | "name" | "role" | "id" | "on" | "stick">): boolean {
  if (rc.make !== "custom" || rc.strokes?.length) return false;
  if (rc.stick === "surface" || sticksByName({ on: rc.on ?? "x", name: rc.name, role: rc.role, stick: rc.stick })) return false;
  const own = nameWords(rc.name, rc.id.replace(/_/g, " "));
  if (own.some((w) => THING_WORDS.includes(w) || CONTAINER_WORDS.includes(w) || FLOAT_WORDS.includes(w))) return false;
  if (own.some((w) => FILL_WORDS.includes(w))) return true;
  // "Surface" / "Top layer": what it is made of is in its role ("coffee surface inside the mug")
  return own.length > 0 && own.every((w) => GENERIC_WORDS.includes(w)) && nameWords(rc.role).some((w) => FILL_WORDS.includes(w));
}

/** A part something can be poured into. */
export interface Vessel {
  id: string;
  name: string;
  make: Recipe["make"];
  kind: "lathe" | "box";
  /** its name says it holds things (cup, bowl, pot, tank) */
  named: boolean;
  /** open at the top with a wall, so a fill can be seen */
  hollow: boolean;
  wall: number;
  /** lathe: the surface as [radius, height] around `center` (heights from center.y, plan frame) */
  profile?: Pt[];
  center: [number, number, number];
  /** the profile's surface is smoothed in Blender (custom lathes): keep further from it */
  smoothed?: boolean;
  /** box: its size */
  size?: [number, number, number];
  /** plan-frame extent, for finding the container a fill was put in */
  y0: number;
  y1: number;
  rx: number;
  rz: number;
  pivot?: Vec3;
  mirror: Part["mirror"];
  array: ArraySpec | null | undefined;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const r4 = (v: number) => Math.round(v * 10000) / 10000;

/** Upright cylinder (start and end one above the other). */
function upright(s: Record<string, unknown>): boolean {
  const a = s.start as number[] | undefined,
    b = s.end as number[] | undefined;
  if (!Array.isArray(a) || !Array.isArray(b) || ![...a.slice(0, 3), ...b.slice(0, 3)].every(isNum)) return false;
  const dy = Math.abs(b[1]! - a[1]!);
  return dy > 1e-3 && Math.hypot(b[0]! - a[0]!, b[2]! - a[2]!) < dy * 0.1;
}

function volume(s: Record<string, unknown>): number {
  if (s.type === "box" && Array.isArray(s.size)) return (s.size as number[]).reduce((p, x) => p * (isNum(x) ? x : 0), 1);
  if (s.type === "cylinder") {
    const a = s.start as number[],
      b = s.end as number[];
    const r = Math.max(Number(s.radius) || 0, Number(s.radiusEnd) || 0);
    return Math.PI * r * r * Math.hypot(b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!);
  }
  return 0;
}

/**
 * Which of a custom part's resolved shapes is the container: an upright lathe first, else the
 * biggest upright cylinder or box. -1 when none is.
 */
export function vesselShapeIndex(shapes: Record<string, unknown>[]): number {
  const lathe = shapes.findIndex((s) => s.type === "lathe" && (s.axis ?? "y") === "y");
  if (lathe >= 0) return lathe;
  let best = -1,
    vol = 0;
  shapes.forEach((s, i) => {
    if ((s.type === "box" || (s.type === "cylinder" && upright(s))) && volume(s) > vol) {
      best = i;
      vol = volume(s);
    }
  });
  return best;
}

/** The wall a hollowed box or cylinder gets: thin, like a real tub. */
export function boxWall(w: number, d: number): number {
  return Math.min(Math.max(Math.min(w, d) * 0.05, 0.015), 0.05);
}

/**
 * The opening cut into a hollow upright cylinder or box (the compiler's own numbers: the
 * resolved shape, a wall in from its sides and bottom, out through its top).
 */
export function hollowCut(s: Record<string, unknown>): Shape | null {
  if (s.type === "box") {
    const c = s.center as number[],
      z = s.size as number[];
    if (![...c, ...z].every(isNum)) return null;
    const wall = boxWall(z[0]!, z[2]!);
    if (z[1]! <= wall * 2) return null;
    const lift = Math.max(z[1]! * 0.1, 0.02);
    const y0 = c[1]! - z[1]! / 2 + wall;
    const y1 = c[1]! + z[1]! / 2 + lift;
    return { type: "box", center: [r4(c[0]!), r4((y0 + y1) / 2), r4(c[2]!)], size: [r4(z[0]! - wall * 2), r4(y1 - y0), r4(z[2]! - wall * 2)] };
  }
  if (s.type === "cylinder" && upright(s)) {
    let a = (s.start as number[]).slice(0, 3),
      b = (s.end as number[]).slice(0, 3);
    let ra = Number(s.radius) || 0,
      rb = isNum(s.radiusEnd) ? s.radiusEnd : ra;
    if (a[1]! > b[1]!) [a, b, ra, rb] = [b, a, rb, ra];
    const len = b[1]! - a[1]!;
    const wall = boxWall(ra * 2, rb * 2);
    if (len <= wall * 2 || Math.min(ra, rb) <= wall * 2) return null;
    const lift = Math.max(len * 0.1, 0.02);
    const at = (t: number) => ra + (rb - ra) * t;
    const t0 = wall / len,
      t1 = 1 + lift / len;
    return {
      type: "cylinder",
      start: [r4(a[0]!), r4(a[1]! + wall), r4(a[2]!)],
      end: [r4(b[0]!), r4(b[1]! + lift), r4(b[2]!)],
      radius: r4(Math.max(at(t0) - wall, 0.004)),
      radiusEnd: r4(Math.max(at(t1) - wall, 0.004)),
    };
  }
  return null;
}

/**
 * The container a compiled part makes, if it could hold something: an upright lathe (a "round"
 * cup, a custom glass) or an upright cylinder or box. Not for top views (up is z there).
 */
export function vesselOf(rc: Recipe, part: Part, strokes: Map<string, Pt[]>, view?: string): Vessel | null {
  if (view === "top" || isFillRecipe(rc)) return null;
  if (!["round", "box", "custom"].includes(rc.make)) return null;
  if (rc.make === "round" && (rc.axis ?? "y") !== "y") return null;
  const resolved = resolveShapes(part.shapes, strokes);
  const i = rc.make === "custom" ? vesselShapeIndex(resolved) : resolved.findIndex((s) => s.type === (rc.make === "round" ? "lathe" : "box"));
  const s = resolved[i];
  if (!s) return null;
  const named = nameWords(rc.name, rc.role, rc.id.replace(/_/g, " ")).some((w) => CONTAINER_WORDS.includes(w));
  const base = { id: rc.id, name: rc.name, make: rc.make, named, pivot: part.pivot, mirror: part.mirror ?? null, array: part.array };
  if (s.type === "lathe") {
    const profile = (s.profile as Pt[]).map(([r, h]) => [r4(r), r4(h)] as Pt);
    const center = (s.center as [number, number, number]).map(r4) as [number, number, number];
    const wall = Number(s.wall) || 0;
    if (profile.length < 2) return null;
    const hs = profile.map((p) => p[1]);
    const rMax = Math.max(...profile.map((p) => p[0]));
    return { ...base, kind: "lathe", hollow: wall > 0, wall, profile, center, smoothed: s.smooth === true && profile.length >= 3, y0: center[1] + Math.min(...hs), y1: center[1] + Math.max(...hs), rx: rMax, rz: rMax };
  }
  const cut = (part.cut ?? []).length > 0;
  if (s.type === "cylinder") {
    let a = (s.start as number[]).slice(0, 3),
      b = (s.end as number[]).slice(0, 3);
    let ra = Number(s.radius) || 0,
      rb = isNum(s.radiusEnd) ? s.radiusEnd : ra;
    if (a[1]! > b[1]!) [a, b, ra, rb] = [b, a, rb, ra];
    const len = b[1]! - a[1]!;
    // as a lathe with a closed bottom: the fill keeps off the floor too
    const profile: Pt[] = [
      [0, 0],
      [r4(ra), 0],
      [r4(rb), r4(len)],
    ];
    const wall = cut ? boxWall(ra * 2, rb * 2) : 0;
    return { ...base, kind: "lathe", hollow: cut, wall, profile, center: [r4(a[0]!), r4(a[1]!), r4(a[2]!)], y0: a[1]!, y1: b[1]!, rx: Math.max(ra, rb), rz: Math.max(ra, rb) };
  }
  if (s.type === "box") {
    const c = (s.center as number[]).map(r4) as [number, number, number];
    const z = (s.size as number[]).map(r4) as [number, number, number];
    const wall = cut ? boxWall(z[0], z[2]) : 0;
    return { ...base, kind: "box", hollow: cut, wall, center: c, size: z, y0: c[1] - z[1] / 2, y1: c[1] + z[1] / 2, rx: z[0] / 2, rz: z[2] / 2 };
  }
  return null;
}

/** The extent of the model's own shapes for a fill (where it put it, how high it filled it). */
export function modelExtent(rc: Recipe, strokes: Map<string, Pt[]>): { lo: [number, number, number]; hi: [number, number, number] } | null {
  const pts = resolveShapes(rc.shapes ?? [], strokes).flatMap(sampleShape);
  if (!pts.length) return null;
  const lo: [number, number, number] = [Infinity, Infinity, Infinity],
    hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of pts)
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, p[k]!);
      hi[k] = Math.max(hi[k]!, p[k]!);
    }
  return { lo, hi };
}

/**
 * The container a fill belongs to: the part it is "on" when that can hold things, else the
 * container its shapes were put in (the smallest one around their middle).
 */
export function findVessel(rc: Recipe, vessels: Map<string, Vessel>, extent: ReturnType<typeof modelExtent>): Vessel | null {
  const on = rc.on ? vessels.get(rc.on) : undefined;
  if (on && on.id !== rc.id && (on.named || on.hollow || on.make === "round")) return on;
  if (!extent) return null;
  const c = [0, 1, 2].map((k) => (extent.lo[k]! + extent.hi[k]!) / 2) as [number, number, number];
  let best: Vessel | null = null;
  for (const v of vessels.values()) {
    if (v.id === rc.id || !(v.named || v.hollow)) continue;
    const h = v.y1 - v.y0;
    const inside = Math.abs(c[0] - v.center[0]) <= v.rx && Math.abs(c[2] - v.center[2]) <= v.rz * 1.25 + 0.05 && c[1] >= v.y0 - h * 0.1 && c[1] <= v.y1 + h * 0.5;
    if (inside && (!best || v.rx * v.rz < best.rx * best.rz)) best = v;
  }
  return best;
}

export interface FittedFill {
  shapes: Shape[];
  /** the container's name, for the control's description */
  containerName: string;
  /** the fill level the model meant (its top, as a share of the container's inside) */
  level: number;
  pivot?: Vec3;
  on: string;
  mirror: Part["mirror"];
  array: ArraySpec | null | undefined;
}

/**
 * The fill's shape inside its container, from the floor up to a surface at `fill` (0..1 of
 * the way to the rim), and the level the model meant. Null if the container has no room.
 */
export function fitFill(vessel: Vessel, extent: ReturnType<typeof modelExtent>, fillParam: string): FittedFill | null {
  const level = (span: number, floor: number) => {
    // the model's top surface, as a share of the inside; a little under the rim when it overflowed
    if (!extent || !(span > 0)) return 0.85;
    const t = (extent.hi[1] - floor) / span;
    return Number.isFinite(t) ? Math.round(Math.min(Math.max(t, 0.15), 0.92) * 100) / 100 : 0.85;
  };
  const L = `clamp(${fillParam}, 0.05, 1)`;
  const common = { pivot: vessel.pivot, on: vessel.id, mirror: vessel.mirror, array: vessel.array, containerName: vessel.name.toLowerCase() };
  if (vessel.kind === "lathe" && vessel.profile) {
    const prof = vessel.profile;
    const hs = prof.map((p) => p[1]);
    const hMin = Math.min(...hs),
      hMax = Math.max(...hs);
    const rMax = Math.max(...prof.map((p) => p[0]), 1e-3);
    // a hair off the inner wall (more where Blender smooths the container's curve)
    const clear = Math.max(0.003, rMax * 0.006) + (vessel.smoothed ? rMax * 0.015 : 0);
    const inner = vessel.wall + clear;
    // an open bottom (a hollow cup is a tube): the fill starts a wall's thickness up, like a floor
    const lowest = prof.reduce((a, p) => (p[1] < a[1] ? p : a));
    const floor = hMin + (lowest[0] > 1e-3 ? inner : 0);
    const top = hMax - clear;
    const span = top - floor;
    if (!(span > 0.01) || rMax <= inner * 1.5) return null;
    return {
      ...common,
      level: level(span, vessel.center[1] + floor),
      shapes: [
        {
          type: "lathe",
          axis: "y",
          center: vessel.center,
          profile: prof,
          inner: r4(inner),
          clip: [r4(floor), `${r4(floor)} + ${r4(span)} * ${L}`] as [Num, Num],
          smooth: false,
        },
      ],
    };
  }
  if (vessel.kind === "box" && vessel.size) {
    const [w, h, d] = vessel.size;
    const clear = Math.max(0.003, Math.max(w, d) * 0.006);
    const inset = vessel.wall + clear;
    const floor = vessel.y0 + (vessel.hollow ? vessel.wall : 0) + clear;
    const top = vessel.y1 - clear;
    const span = top - floor;
    if (!(span > 0.01) || w <= inset * 3 || d <= inset * 3 || h <= 0) return null;
    return {
      ...common,
      level: level(span, floor),
      shapes: [
        {
          type: "box",
          center: [vessel.center[0], `${r4(floor)} + ${r4(span)} * ${L} / 2`, vessel.center[2]],
          size: [r4(w - inset * 2), `${r4(span)} * ${L}`, r4(d - inset * 2)],
        },
      ],
    };
  }
  return null;
}
