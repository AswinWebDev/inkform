/**
 * Layout of repeated parts, run once the whole reading is known (compileRecipes).
 *
 * A quick drawing of a table shows four legs in a row; built literally, that is
 * a flat "fence". Here the compiler works out what the person meant:
 *
 *  - depth: legs and wheels of furniture, animals and vehicles go to the corners
 *    (front pair +z, back pair -z, a back leg lined up behind its front leg; only
 *    two drawn -> mirrored to the far side), spaced from the parent's depth, which
 *    is widened when a table top or seat was read as a thin plate;
 *  - attachment: a leg's top end is snapped onto its parent's underside, so legs
 *    meet the table top with no gap and don't poke through it;
 *  - equal parts (clean mode): legs, wheels and arms of one family share the
 *    median length / size and thickness, and legs and wheels stand on one floor line.
 *
 * Everything is written back into the recipes (z, mirror, thickness, depth and a
 * relative `fit`), so later per-part recompiles (part tools, remix) keep it.
 * Families come from shared/links.ts, the same grouping that links controls.
 */
import { envelope, type Pt } from "../../shared/geometry.ts";
import { familyName, partFamilies } from "../../shared/links.ts";
import type { Plan } from "../../shared/plan.ts";
import type { Recipe, RecipeFit } from "../../shared/recipe.ts";

export interface LayoutContext {
  view: Plan["view"];
  /** subject and title, for the kind of object (furniture, vehicle, animal) */
  subject: string;
  clean: boolean;
  warn: (m: string) => void;
}

type Kind = "leg" | "wheel" | "arm";

const LEG_WORDS = new Set(["leg", "foot", "feet", "paw", "hoof", "post", "support"]);
const WHEEL_WORDS = new Set(["wheel", "tire", "tyre", "caster", "castor"]);
const ARM_WORDS = new Set(["arm", "armrest"]);

const FURNITURE =
  /\b(table|desk|chair|stool|bench|bed|sofa|couch|armchair|cabinet|dresser|nightstand|shelf|shelves|bookcase|piano|workbench|crib|cot|ottoman|counter|trestle|easel|loveseat|throne|furniture|footstool|sideboard|wardrobe)\b/;
const SEATS = /\b(chair|stool|armchair|throne|seat|footstool)\b/;
const VEHICLE =
  /\b(car|cars|truck|van|bus|jeep|taxi|cab|tractor|wagon|cart|trolley|skateboard|train|locomotive|tank|pickup|lorry|buggy|stroller|pram|racecar|suv|ambulance|firetruck|limo|limousine|sedan|coupe|hatchback|minivan|camper|caravan|trailer|bulldozer|digger|excavator|forklift|kart|vehicle|automobile|roadster|convertible)\b/;
const CARS = /\b(car|cars|taxi|cab|jeep|suv|racecar|sedan|coupe|hatchback|limo|limousine|roadster|convertible|automobile|buggy|kart)\b/;
const TWO_WHEELER = /\b(bike|bicycle|motorbike|motorcycle|scooter|moped|unicycle|tricycle|trike|segway|wheelchair|wheelbarrow)\b/;
const QUADRUPED =
  /\b(dog|puppy|cat|kitten|horse|pony|cow|bull|calf|pig|piglet|sheep|lamb|goat|deer|elephant|giraffe|lion|tiger|leopard|cheetah|bear|fox|wolf|zebra|rhino|rhinoceros|hippo|camel|donkey|mule|llama|alpaca|moose|elk|reindeer|unicorn|dinosaur|triceratops|stegosaurus|brontosaurus|lizard|crocodile|alligator|turtle|tortoise|hamster|mouse|rat|squirrel|raccoon|panda|koala|otter|badger|hedgehog|ox|buffalo|bison|antelope|gazelle|dachshund|poodle|puppy)\b/;

const BUILDING =
  /\b(house|home|cottage|hut|cabin|barn|shed|building|tower|castle|church|shop|store|garage|kennel|doghouse|robot|box|crate|chest|fridge|refrigerator|oven|computer|tv|television|monitor|phone|camera|toaster|microwave|speaker|radio)\b/;

export interface SubjectClass {
  furniture: boolean;
  seat: boolean;
  vehicle: boolean;
  car: boolean;
  quadruped: boolean;
  /** boxy things: buildings, appliances, robots */
  boxy: boolean;
}

export function subjectClass(subject: string): SubjectClass {
  const s = subject.toLowerCase();
  const twoWheeler = TWO_WHEELER.test(s);
  return {
    furniture: FURNITURE.test(s),
    seat: SEATS.test(s),
    vehicle: VEHICLE.test(s) && !twoWheeler,
    car: CARS.test(s) && !twoWheeler,
    quadruped: QUADRUPED.test(s),
    boxy: BUILDING.test(s),
  };
}

/** How deep a piece of furniture is, relative to its drawn width. */
function depthRatio(subject: string, cls: SubjectClass): number {
  const s = subject.toLowerCase();
  if (cls.seat) return 0.9;
  if (/\bbench\b/.test(s)) return 0.32;
  if (/\b(shelf|shelves|bookcase|cabinet|dresser|sideboard|wardrobe|counter|piano)\b/.test(s)) return 0.4;
  if (/\b(bed|cot|crib)\b/.test(s)) return 1.4;
  return 0.55;
}

export function partKind(name: string): Kind | null {
  const words = familyName(name).split(" ");
  const last = words[words.length - 1] ?? "";
  if (LEG_WORDS.has(last)) return "leg";
  if (WHEEL_WORDS.has(last)) return "wheel";
  if (ARM_WORDS.has(last)) return "arm";
  return null;
}

// ------------------------------------------------------------------ geometry helpers

interface Box {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
}

function boxOf(paths: Pt[][]): Box | null {
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  for (const p of paths)
    for (const [x, y] of p) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
  if (!Number.isFinite(x0)) return null;
  return { x0, x1, y0, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 };
}

const median = (v: number[]) => {
  const s = v.slice().sort((a, b) => a - b);
  const n = s.length;
  return n ? (n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2) : 0;
};
const r4 = (v: number) => Math.round(v * 10000) / 10000;

interface Info {
  rc: Recipe;
  paths: Pt[][];
  box: Box | null;
}

function pathLen(p: Pt[]): number {
  let l = 0;
  for (let i = 1; i < p.length; i++) l += Math.hypot(p[i]![0] - p[i - 1]![0], p[i]![1] - p[i - 1]![1]);
  return l;
}

/** Radius of a leg / arm: its tube radius, or half the width of a drawn outline. */
function radiusOf(m: Info): number {
  const b = m.box!;
  if (m.rc.make === "tube") {
    // two parallel lines: half their spacing, unless the given thickness is close to it (as the compiler decides)
    if (m.paths.length === 2) {
      const drawn = Math.max(Math.min(b.w, b.h) / 2, 0.01);
      const t = m.rc.thickness;
      return t && t >= drawn * 0.7 && t <= drawn * 1.4 ? t : drawn;
    }
    if (m.rc.thickness) return m.rc.thickness;
    return Math.max(Math.min(b.w, b.h) * 0.09, 0.02);
  }
  return Math.max(Math.min(b.w, b.h) / 2, 0.01);
}

/** How deep (along z) a part is built. */
export function depthOf(m: Info): number {
  const rc = m.rc;
  const b = m.box;
  if (!b) return 0.2;
  switch (rc.make) {
    case "box":
      return rc.depth ?? Math.min(b.w, b.h);
    case "flat":
      return rc.thickness ?? 0.04;
    case "fold":
      return rc.thickness ?? 0.035;
    case "disc":
      return rc.thickness ?? Math.max(((b.w + b.h) / 4) * 0.35, 0.02);
    case "body": {
      const axis = rc.axis ?? (b.w >= b.h ? "x" : "y");
      return (axis === "x" ? b.h : b.w) * (rc.depth ?? 0.85);
    }
    case "round":
      return (rc.axis ?? "y") === "y" ? b.w : b.h;
    case "ball":
      return (rc.depth ?? 1) * Math.min(b.w, b.h);
    case "puff": {
      const g = Math.max(Math.sqrt(b.w * b.h), 0.04);
      return Math.min(Math.max(rc.depth ?? g * 0.62, g * 0.35), g * 1.25);
    }
    default:
      return Math.min(b.w, b.h);
  }
}

/** Half the depth of a lofted body at drawing position x (its cross-section there). */
function bodyHalfDepthAt(m: Info, x: number): number {
  const rc = m.rc;
  const b = m.box!;
  const axis = rc.axis ?? (b.w >= b.h ? "x" : "y");
  if (axis !== "x" || rc.section === "round") return depthOf(m) / 2;
  const rows = envelope(m.paths, "x", 24);
  const row = nearestRow(rows, x);
  if (!row) return depthOf(m) / 2;
  return ((row[2] - row[1]) / 2) * (rc.depth ?? 0.85);
}

function nearestRow(rows: [number, number, number][], pos: number): [number, number, number] | null {
  if (!rows.length) return null;
  if (pos < rows[0]![0] - 0.05 || pos > rows[rows.length - 1]![0] + 0.05) return null;
  let best = rows[0]!;
  for (const r of rows) if (Math.abs(r[0] - pos) < Math.abs(best[0] - pos)) best = r;
  return best;
}

/**
 * Lowest point of the built parent at (x, z): where a leg standing there meets
 * it. Slabs are flat underneath; rounded bodies curve up away from z = 0.
 */
export function undersideAt(parent: Info, x: number, z: number): number | null {
  const b = parent.box;
  if (!b) return null;
  const rc = parent.rc;
  switch (rc.make) {
    case "box":
    case "flat":
    case "fold":
    case "disc":
      return b.y0;
    case "body": {
      const axis = rc.axis ?? (b.w >= b.h ? "x" : "y");
      if (axis !== "x") return b.y0;
      const row = nearestRow(envelope(parent.paths, "x", 24), x);
      if (!row) return null;
      const c = (row[1] + row[2]) / 2,
        hh = (row[2] - row[1]) / 2;
      if (rc.section === "round") return row[1];
      const rz = hh * (rc.depth ?? 0.85);
      const q = rz > 0 ? 1 - (z / rz) ** 2 : 0;
      return q > 0 ? c - hh * Math.sqrt(q) : null;
    }
    case "ball":
    case "puff": {
      const rz = depthOf(parent) / 2;
      const rx = b.w / 2,
        ry = b.h / 2;
      const q = 1 - ((x - b.cx) / rx) ** 2 - (rz > 0 ? (z / rz) ** 2 : 1);
      if (q <= 0) return null;
      if (rc.make === "ball") return b.cy - ry * Math.sqrt(q);
      // a puff's silhouette bottom at x, pulled up toward the rim
      const row = nearestRow(envelope(parent.paths, "x", 24), x);
      const lo = row ? row[1] : b.y0;
      const c = row ? (row[1] + row[2]) / 2 : b.cy;
      return c - (c - lo) * Math.sqrt(Math.max(0, 1 - (rz > 0 ? (z / rz) ** 2 : 1)));
    }
    case "round": {
      if ((rc.axis ?? "y") !== "y") return b.y0;
      const d = Math.hypot(x - b.cx, z);
      const rows = envelope(parent.paths, "y", 32);
      for (const [y, lo, hi] of rows) {
        const twoSided = lo < b.cx - 0.02 && hi > b.cx + 0.02;
        const r = twoSided ? (hi - lo) / 2 : Math.max(Math.abs(hi - b.cx), Math.abs(lo - b.cx));
        if (r >= d) return y;
      }
      return null;
    }
    default:
      return b.y0;
  }
}

function setFit(rc: Recipe, f: RecipeFit) {
  const fit: RecipeFit = { sx: r4(f.sx ?? 1), sy: r4(f.sy ?? 1), dx: r4(f.dx ?? 0), dy: r4(f.dy ?? 0) };
  const clampV = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  fit.sx = clampV(fit.sx!, 0.2, 5);
  fit.sy = clampV(fit.sy!, 0.2, 5);
  fit.dx = clampV(fit.dx!, -3, 3);
  fit.dy = clampV(fit.dy!, -3, 3);
  rc.fit = fit.sx === 1 && fit.sy === 1 && fit.dx === 0 && fit.dy === 0 ? undefined : fit;
}

// ------------------------------------------------------------------ splitting

/**
 * A single recipe that bundles several separate repeated things ("Legs" drawn
 * with four strokes, "Wheels" with two circles) becomes one part per thing, so
 * each can be built and laid out on its own. Strokes that overlap (a wheel and
 * its hub) or two parallel lines (the two sides of one tube) stay together.
 */
export function splitBundles(
  recipes: Recipe[],
  strokes: Map<string, Pt[]>,
  twin: (a: Pt[], b: Pt[]) => boolean,
  groupsOf: (ids: string[]) => string[][],
): { recipes: Recipe[]; renamed: Map<string, string[]> } {
  const out: Recipe[] = [];
  const renamed = new Map<string, string[]>();
  const taken = new Set(recipes.map((r) => r.id));
  for (const rc of recipes) {
    const groups = ["tube", "disc", "ball", "box"].includes(rc.make) && rc.strokes.length >= 2 ? groupsOf(rc.strokes) : [];
    const boxes = groups.map((g) => boxOf(g.map((id) => strokes.get(id) ?? [])));
    const apart =
      groups.length >= 2 &&
      boxes.every((a, i) => a && boxes.every((b, j) => i === j || (b && (a.x1 < b.x0 - 0.01 || b.x1 < a.x0 - 0.01 || a.y1 < b.y0 - 0.01 || b.y1 < a.y0 - 0.01))));
    const pair = rc.make === "tube" && rc.strokes.length === 2 ? [strokes.get(rc.strokes[0]!), strokes.get(rc.strokes[1]!)] : null;
    if (!apart || (pair && pair[0] && pair[1] && twin(pair[0], pair[1]))) {
      out.push(rc);
      continue;
    }
    const base = rc.name.replace(/([^s])s$/i, "$1").trim() || rc.name;
    const ids: string[] = [];
    groups.forEach((g, k) => {
      let id = `${rc.id}_${k + 1}`;
      let n = 2;
      while (taken.has(id)) id = `${rc.id}_${k + 1}_${n++}`;
      taken.add(id);
      ids.push(id);
      out.push({ ...structuredClone(rc), id, name: `${base} ${k + 1}`, strokes: g });
    });
    renamed.set(rc.id, ids);
    // children of the bundle stay attached to its first piece
    for (const r of recipes) if (r.on === rc.id) r.on = ids[0];
  }
  return { recipes: out, renamed };
}

// ------------------------------------------------------------------ main pass

export function layoutRecipes(recipes: Recipe[], geometry: (rc: Recipe) => Pt[][], ctx: LayoutContext): Set<string> {
  const dropped = new Set<string>();
  // a fresh layout every full compile (the clean setting may have changed)
  for (const rc of recipes) rc.fit = undefined;
  const info = new Map<string, Info>();
  for (const rc of recipes) {
    const paths = rc.make === "custom" ? [] : geometry(rc);
    info.set(rc.id, { rc, paths, box: boxOf(paths) });
  }
  const cls = subjectClass(ctx.subject);
  // a rounded-box section is for vehicles and boxy things; a fish or a rocket stays round
  if (!cls.vehicle && !cls.boxy) for (const rc of recipes) if (rc.section === "round") rc.section = undefined;
  const families = partFamilies(recipes.map((r) => ({ id: r.id, name: r.name, on: r.on })));
  const inFamily = new Set(families.flat());
  for (const family of families) {
    const members = family.map((id) => info.get(id)!).filter(Boolean);
    const kind = partKind(members[0]!.rc.name);
    const drawn = members.filter((m) => m.rc.make !== "custom" && m.box && m.paths.length);
    const custom = members.filter((m) => m.rc.make === "custom");
    if (!drawn.length) continue;
    if (ctx.view === "front") unfoldFrontPair(drawn);
    if (!kind) continue;
    if (kind === "leg") layoutLegs(drawn, custom, info, cls, ctx, dropped);
    else if (kind === "wheel") layoutWheels(drawn, custom, info, cls, ctx, dropped);
    else if (ctx.clean) equalizeArms(drawn, info);
  }
  // a tree crown or a bush is round in every direction, not a cushion
  for (const m of info.values()) if (m.box && CROWN.test(m.rc.name)) roundCrown(m);
  // a single leg (a pedestal, a stand) still meets its parent
  for (const rc of recipes) {
    if (inFamily.has(rc.id) || rc.make === "custom" || partKind(rc.name) !== "leg" || !rc.on) continue;
    const m = info.get(rc.id)!;
    const parent = info.get(rc.on);
    if (!m.box || !parent?.box) continue;
    const t = snapTop(m, parent, rc.z ?? 0, 0);
    if (t !== null) stretch(m, t, m.box.y0, 1, 0);
  }
  return dropped;
}

const CROWN = /\b(crown|canopy|foliage|treetop|tree top|bush|shrub|leaves|leafy top)\b/i;

function roundCrown(m: Info) {
  const b = m.box!;
  if (m.rc.make === "puff") {
    const g = Math.sqrt(b.w * b.h);
    const want = Math.min(1.2 * g, 0.95 * Math.max(b.w, b.h));
    if (depthOf(m) < 0.8 * want) m.rc.depth = r4(want);
  } else if (m.rc.make === "ball" && (m.rc.depth ?? 1) < 0.9) m.rc.depth = 1;
}

/** The part a family hangs from: its `on`, else the part right above (legs) / around (wheels) it. */
function parentOf(drawn: Info[], info: Map<string, Info>, kind: Kind): Info | null {
  const on = drawn[0]!.rc.on;
  if (on && info.get(on)?.box) return info.get(on)!;
  const ids = new Set(drawn.map((m) => m.rc.id));
  const x0 = Math.min(...drawn.map((m) => m.box!.x0)),
    x1 = Math.max(...drawn.map((m) => m.box!.x1));
  const top = Math.max(...drawn.map((m) => m.box!.y1));
  const span = Math.max(x1 - x0, 0.05);
  let best: Info | null = null,
    score = 0;
  for (const m of info.values()) {
    if (ids.has(m.rc.id) || !m.box || m.rc.make === "custom") continue;
    const b = m.box;
    const overlap = Math.max(0, Math.min(b.x1, x1) - Math.max(b.x0, x0)) / span;
    if (overlap < 0.6) continue;
    const near = kind === "leg" ? Math.abs(b.y0 - top) < 0.25 * Math.max(b.h, 0.2) + 0.08 : b.y0 < top && b.y1 > top - 0.05;
    if (!near) continue;
    const sc = overlap * b.w * Math.max(b.h, 0.05);
    if (sc > score) {
      score = sc;
      best = m;
    }
  }
  return best;
}

/** Target y for a leg's top end on its parent's underside (slightly inside it), or null. */
function snapTop(m: Info, parent: Info, z: number, dx: number): number | null {
  const b = m.box!,
    pb = parent.box!;
  // only legs hanging below their parent
  if (b.cy >= pb.cy) return null;
  const x = b.cx + dx;
  if (x < pb.x0 - 0.02 || x > pb.x1 + 0.02) return null;
  const under = undersideAt(parent, x, z) ?? pb.y0;
  const slab = ["box", "flat", "fold", "disc"].includes(parent.rc.make);
  const r = radiusOf(m);
  const overlap = slab ? Math.min(0.45 * pb.h, Math.max(r, 0.012)) : Math.max(r * 1.2, 0.015);
  const target = under + overlap;
  // a leg drawn far from its parent is not "almost touching": leave it
  if (Math.abs(target - b.y1) > Math.max(0.35 * b.h, 0.1)) return null;
  return target;
}

/** Maps a part's drawn y range onto [bottom, top] (and its width by sx), moved by dx. */
function stretch(m: Info, top: number, bottom: number, sx: number, dx: number) {
  const b = m.box!;
  if (b.h < 1e-4 || top - bottom < 1e-4) return;
  const sy = (top - bottom) / b.h;
  const dy = bottom - b.cy - sy * (b.y0 - b.cy);
  setFit(m.rc, { sx, sy, dx, dy });
}

function setDepth(m: Info, depth: number) {
  const rc = m.rc;
  if (rc.make === "box") rc.depth = r4(depth);
  else if (rc.make === "flat") rc.thickness = r4(depth);
  else if (rc.make === "puff" && m.box && m.box.h < 0.45 * m.box.w) {
    // a seat or table top seen edge-on, read as a cushion: build it as a slab that deep
    rc.make = "flat";
    rc.thickness = r4(depth);
  }
}

function layoutLegs(
  drawn: Info[],
  custom: Info[],
  info: Map<string, Info>,
  cls: SubjectClass,
  ctx: LayoutContext,
  dropped: Set<string>,
) {
  const parent = parentOf(drawn, info, "leg");
  drawn.sort((a, b) => a.box!.cx - b.box!.cx);
  const n = drawn.length;
  const oneDepth = drawn.every((m) => Math.abs((m.rc.z ?? 0) - (drawn[0]!.rc.z ?? 0)) < 0.02 && !m.rc.mirror && !m.rc.array);
  // furniture and animals always get legs at the corners; anything else only when
  // three or more legs were built in one plane (a fence is never what was meant)
  const arrange = !!parent && (cls.furniture || cls.quadruped || (n >= 3 && oneDepth));
  const dxOf = new Map<string, number>();
  const near = new Set<string>();
  if (arrange && parent) {
    // a table top or seat read as a thin plate gets the depth of the piece of furniture
    if (cls.furniture && parent.box && ["box", "flat", "puff"].includes(parent.rc.make)) {
      const want = depthRatio(ctx.subject, cls) * parent.box.w;
      if (depthOf(parent) < want * 0.8) setDepth(parent, want);
    }
    const D = depthOf(parent);
    if (cls.furniture && (ctx.view === "side" || ctx.view === "three_quarter")) widenSlabs(parent, D, new Set(drawn.map((m) => m.rc.id)), info);
    if (cls.furniture && ctx.view === "front") placeBackrest(parent, D, info);
    const r = median(drawn.map(radiusOf));
    const inset = Math.max(1.6 * r, 0.08 * D);
    const zFor = (m: Info) => {
      let z = Math.max(D / 2 - inset, D * 0.22);
      // under a rounded body, stay well inside its cross-section there
      if (parent.rc.make === "body" || parent.rc.make === "ball" || parent.rc.make === "puff") z = Math.min(z, 0.55 * bodyHalfDepthAt(parent, m.box!.cx));
      return Math.max(z, 0.02);
    };
    if (n === 2) {
      for (const m of drawn) {
        m.rc.z = Math.round(zFor(m) * 1000) / 1000;
        m.rc.mirror = "z";
        m.rc.array = null;
        near.add(m.rc.id);
      }
      for (const c of custom) dropped.add(c.rc.id);
    } else if (n >= 4 && n % 2 === 0) {
      // neighbours pair up: the one reaching lower on the page is nearer the viewer
      for (let k = 0; k < n; k += 2) {
        const a = drawn[k]!,
          b = drawn[k + 1]!;
        const tie = Math.abs(a.box!.y0 - b.box!.y0) < 0.01;
        const outerFirst = k < n / 2;
        const aNear = tie ? outerFirst : a.box!.y0 < b.box!.y0;
        const [front, back] = aNear ? [a, b] : [b, a];
        front.rc.z = Math.round(zFor(front) * 1000) / 1000;
        back.rc.z = -Math.round(zFor(back) * 1000) / 1000;
        front.rc.mirror = back.rc.mirror = null;
        near.add(front.rc.id);
        // furniture: the back leg stands right behind its front leg (a rectangle of legs)
        if (!cls.quadruped) dxOf.set(back.rc.id, front.box!.cx - back.box!.cx);
      }
      for (const c of custom) dropped.add(c.rc.id);
    } else if (n === 3) {
      const [a, mid, c] = drawn as [Info, Info, Info];
      a.rc.z = Math.round(zFor(a) * 0.7 * 1000) / 1000;
      c.rc.z = Math.round(zFor(c) * 0.7 * 1000) / 1000;
      mid.rc.z = -Math.round(zFor(mid) * 1000) / 1000;
      for (const m of drawn) m.rc.mirror = null;
      near.add(a.rc.id).add(c.rc.id);
    }
    if (dropped.size && custom.length) ctx.warn(`replaced ${custom.length} invented leg part(s) with the drawn legs at the corners`);
  }
  // attachment and equal legs. Legs moved to the back were drawn shorter as a perspective
  // cue, not because they are shorter: they reach the floor in both modes.
  const perspective = dxOf.size > 0 || (near.size > 0 && near.size < n);
  const floor = ctx.clean || perspective ? median((near.size ? drawn.filter((m) => near.has(m.rc.id)) : drawn).map((m) => m.box!.y0)) : null;
  const outlineLegs = drawn.filter((m) => m.rc.make !== "tube");
  const medW = outlineLegs.length ? median(outlineLegs.map((m) => m.box!.w)) : 0;
  const medR = median(drawn.filter((m) => m.rc.make === "tube").map(radiusOf));
  for (const m of drawn) {
    const b = m.box!;
    const dx = dxOf.get(m.rc.id) ?? 0;
    let top = b.y1;
    if (parent) top = snapTop(m, parent, m.rc.z ?? 0, dx) ?? top;
    let bottom = b.y0;
    // a common floor, unless that would turn the leg upside down
    if (floor !== null && floor < top - 0.02) bottom = floor;
    const sx = ctx.clean && m.rc.make !== "tube" && medW > 0 && b.w > 0 ? Math.min(Math.max(medW / b.w, 0.5), 2) : 1;
    if (ctx.clean && m.rc.make === "tube" && medR > 0) m.rc.thickness = r4(medR);
    if (top !== b.y1 || bottom !== b.y0 || sx !== 1 || dx !== 0) stretch(m, top, bottom, sx, dx);
  }
}

/**
 * Furniture seen from the side: every slab touching the seat or top (a chair back, an
 * apron, a shelf) is as wide as the piece of furniture, centred like it. Arms stay as drawn.
 */
function widenSlabs(parent: Info, D: number, legs: Set<string>, info: Map<string, Info>) {
  const pb = parent.box;
  if (!pb || !["box", "flat"].includes(parent.rc.make)) return;
  for (const o of info.values()) {
    const r = o.rc;
    if (r === parent.rc || legs.has(r.id) || !o.box || !(r.make === "box" || r.make === "flat")) continue;
    if (/\barm/i.test(r.name)) continue;
    const b = o.box;
    const touching = b.x1 >= pb.x0 - 0.05 && b.x0 <= pb.x1 + 0.05 && b.y1 >= pb.y0 - 0.05 && b.y0 <= pb.y1 + 0.05;
    if (!touching || Math.max(b.w, b.h) < 0.25 * pb.w || depthOf(o) >= 0.6 * D) continue;
    setDepth(o, D);
    r.z = parent.rc.z;
  }
}

/**
 * In a front view, a left and a right part drawn on either side (a rocket's fins, a bird's
 * spread wings) are both already there and lie in the drawing plane: folding them out toward
 * the viewer and mirroring them would only make stubs.
 */
function unfoldFrontPair(drawn: Info[]) {
  const folds = drawn.filter((m) => m.rc.make === "fold");
  if (folds.length < 2) return;
  const cx = drawn.reduce((s, m) => s + m.box!.cx, 0) / drawn.length;
  const left = folds.some((m) => m.box!.cx < cx - 0.02),
    right = folds.some((m) => m.box!.cx > cx + 0.02);
  if (!left || !right) return;
  for (const m of folds) {
    m.rc.make = "flat";
    m.rc.thickness = m.rc.thickness ?? 0.035;
    m.rc.mirror = null;
    m.rc.z = 0;
    m.rc.hinge = undefined;
  }
}

/** A chair seen from the front: its back stands at the back edge of the seat, not in the middle. */
function placeBackrest(seat: Info, D: number, info: Map<string, Info>) {
  const sb = seat.box;
  if (!sb) return;
  for (const o of info.values()) {
    const r = o.rc;
    if (r === seat.rc || !o.box || !["box", "flat", "puff", "body", "round"].includes(r.make)) continue;
    if (!/\b(back ?rest|backrest|chair back|seat back|back)\b/i.test(r.name)) continue;
    if (r.on && r.on !== seat.rc.id && r.on !== seat.rc.on) continue;
    if (o.box.cy <= sb.cy) continue;
    const half = Math.min(depthOf(o) / 2, D / 4);
    const z = Math.round((-D / 2 + half) * 1000) / 1000;
    if ((r.z ?? 0) > z) r.z = z;
  }
}

function layoutWheels(
  drawn: Info[],
  custom: Info[],
  info: Map<string, Info>,
  cls: SubjectClass,
  ctx: LayoutContext,
  dropped: Set<string>,
) {
  const sideView = ctx.view === "side" || ctx.view === "three_quarter";
  const parent = parentOf(drawn, info, "wheel");
  if (cls.vehicle && sideView && parent) {
    // a vehicle body is as wide as a car is: about 1.25x its drawn height (cars), ~1x (others)
    if (parent.rc.make === "body") {
      const want = cls.car ? 1.25 : 0.95;
      if ((parent.rc.depth ?? 0.85) < want) parent.rc.depth = want;
      if (!parent.rc.section) parent.rc.section = "round";
    } else if (parent.rc.make === "box" || parent.rc.make === "flat") {
      const want = (cls.car ? 1.25 : 0.95) * (parent.box?.h ?? 0.3);
      if (depthOf(parent) < want * 0.8) setDepth(parent, want);
    }
    const D = depthOf(parent);
    // windows, doors, lights drawn on the body: placed again on its new surface (and mirrored)
    const pb = parent.box!;
    const family = new Set([...drawn, ...custom].map((m) => m.rc.id));
    for (const o of info.values()) {
      const r = o.rc;
      if (r === parent.rc || family.has(r.id) || !o.box || !["flat", "disc", "ball", "puff"].includes(r.make)) continue;
      const inside = o.box.cx > pb.x0 && o.box.cx < pb.x1 && o.box.cy > pb.y0 && o.box.cy < pb.y1;
      const small = o.box.w * o.box.h < 0.6 * pb.w * pb.h;
      if ((r.on === parent.rc.id || inside) && small && (r.z === undefined || r.z >= 0)) {
        r.z = undefined;
        if (!r.on) r.on = parent.rc.id;
      }
    }
    // wheels drawn on the near side: put them at the body's side, the far ones mirrored
    for (const m of drawn) {
      const t = m.rc.make === "disc" ? (m.rc.thickness ?? Math.max(((m.box!.w + m.box!.h) / 4) * 0.35, 0.02)) : Math.min(m.box!.w, m.box!.h) * 0.3;
      const half = parent.rc.make === "body" ? bodyHalfDepthAt(parent, m.box!.cx) : D / 2;
      m.rc.z = Math.round(Math.max(half - t * 0.3, t) * 1000) / 1000;
      m.rc.mirror = "z";
      m.rc.array = null;
    }
    for (const c of custom) dropped.add(c.rc.id);
  }
  if (!ctx.clean || drawn.length < 2) return;
  // equal wheels standing on one ground line
  const radii = drawn.map((m) => (m.box!.w + m.box!.h) / 4);
  const rMed = median(radii);
  if (radii.some((r) => r > rMed * 1.6 || r < rMed / 1.6)) return; // deliberately different (a tractor)
  const ground = median(drawn.map((m) => m.box!.cy - (m.box!.w + m.box!.h) / 4));
  drawn.forEach((m, i) => {
    const s = rMed / radii[i]!;
    const dy = ground + rMed - m.box!.cy;
    if (Math.abs(s - 1) > 1e-6 || Math.abs(dy) > 1e-6) setFit(m.rc, { sx: s, sy: s, dx: 0, dy });
  });
}

/** Arms of one family get the same length (kept attached where they meet the body) and thickness. */
function equalizeArms(drawn: Info[], info: Map<string, Info>) {
  const tubes = drawn.filter((m) => m.rc.make === "tube");
  if (tubes.length < 2) return;
  const lens = tubes.map((m) => m.paths.reduce((s, p) => s + pathLen(p), 0) / Math.max(m.paths.length, 1));
  const lMed = median(lens);
  if (!(lMed > 0) || lens.some((l) => l > lMed * 1.6 || l < lMed / 1.6)) return;
  const rMed = median(tubes.map(radiusOf));
  tubes.forEach((m, i) => {
    const b = m.box!;
    const parent = m.rc.on ? info.get(m.rc.on)?.box : null;
    const ref = parent ? [parent.cx, parent.cy] : [b.cx, b.cy];
    // the attachment end: the end of the arm closest to what it is attached to
    const ends = m.paths.flatMap((p) => [p[0]!, p[p.length - 1]!]);
    let a = ends[0]!;
    for (const e of ends) if (Math.hypot(e[0] - ref[0]!, e[1] - ref[1]!) < Math.hypot(a[0] - ref[0]!, a[1] - ref[1]!)) a = e;
    const s = lMed / lens[i]!;
    m.rc.thickness = r4(rMed);
    if (Math.abs(s - 1) > 1e-6) setFit(m.rc, { sx: s, sy: s, dx: (1 - s) * (a[0] - b.cx), dy: (1 - s) * (a[1] - b.cy) });
  });
}
