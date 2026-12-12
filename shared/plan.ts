/**
 * The modeling plan: what the vision model writes after reading a sketch.
 *
 * Frame: the drawing plane is XY (X right, Y up), Z points toward the viewer.
 * The sketch is normalized so its longest side spans -1..1.
 *
 * Any number may instead be an expression string over parameter ids,
 * e.g. "0.12 + 0.4 * wingspan". Parameters become generated controls.
 */

export type Num = number | string;
export type Vec2 = [Num, Num];
export type Vec3 = [Num, Num, Num];
export type Axis = "x" | "y" | "z";
export type Plane = "XY" | "XZ" | "ZY";

export const FINISHES = [
  "matte",
  "satin",
  "glossy",
  "ceramic",
  "metal",
  "chrome",
  "glass",
  "wood",
  "rubber",
  "fabric",
  "glow",
] as const;
export type Finish = (typeof FINISHES)[number];

export interface LoftSection {
  at: Num;
  /** extent on the two remaining axes in xyz order (axis x -> [y, z]) */
  size: Vec2;
  center?: Vec2;
}

export type Shape =
  | { type: "box"; center: Vec3; size: Vec3; round?: Num }
  | { type: "ellipsoid"; center: Vec3; radii: Vec3 }
  | { type: "cylinder"; start: Vec3; end: Vec3; radius: Num; radiusEnd?: Num; round?: Num }
  | {
      type: "torus";
      center: Vec3;
      axis?: Axis;
      radius: Num;
      thickness: Num;
      arc?: Num;
      startAngle?: Num;
    }
  | {
      type: "extrude";
      plane?: Plane;
      points?: Vec2[];
      /** use the drawn outline: stroke ids, chained and closed (plane XY only) */
      strokes?: string[];
      /** the cleaned-up outline of those strokes (compiler-made; used instead of looking them up) */
      paths?: [number, number][][];
      depth: Num;
      offset?: Num;
      round?: Num;
      smooth?: boolean;
    }
  | {
      type: "inflate";
      plane?: Plane;
      points?: Vec2[];
      /** inflate the drawn outline (strokes chained and closed) */
      strokes?: string[];
      paths?: [number, number][][];
      /** full thickness at the fattest point */
      depth: Num;
      offset?: Num;
      smooth?: boolean;
    }
  | {
      type: "lathe";
      axis?: Axis;
      center?: Vec3;
      /** [radius, height] pairs, height measured along the axis from center */
      profile?: Vec2[];
      /** revolve the drawn silhouette of these strokes around the axis */
      strokes?: string[];
      paths?: [number, number][][];
      range?: Vec2;
      wall?: Num;
      /**
       * compiler-made fills (coffee in a mug): build the solid INSIDE this surface instead,
       * staying this far from it (the container's wall plus a hair)
       */
      inner?: Num;
      /** compiler-made fills: only between these heights (measured like profile heights) */
      clip?: Vec2;
      smooth?: boolean;
    }
  | {
      type: "loft";
      axis?: Axis;
      sections?: LoftSection[];
      /** derive sections from the drawn silhouette of these strokes */
      strokes?: string[];
      paths?: [number, number][][];
      range?: Vec2;
      /** depth (toward viewer) as a fraction of the drawn height, for stroke lofts */
      depthRatio?: Num;
      /** stroke lofts: the same depth all along (the tallest section's), rounded off at the ends (vehicles) */
      uniform?: boolean;
      shape?: "ellipse" | "round" | "rect";
      smooth?: boolean;
    }
  | {
      type: "tube";
      points?: Vec3[];
      /** follow a drawn stroke (in the XY plane at depth z) */
      strokes?: string[];
      paths?: [number, number][][];
      z?: Num;
      radius: Num;
      radiusEnd?: Num;
      closed?: boolean;
      smooth?: boolean;
      caps?: "flat" | "round";
    };

export type ShapeType = Shape["type"];
export const SHAPE_TYPES: ShapeType[] = ["box", "ellipsoid", "cylinder", "torus", "extrude", "inflate", "lathe", "loft", "tube"];

export type ArraySpec =
  | { mode: "linear"; count: Num; step: Vec3 }
  | { mode: "radial"; count: Num; axis?: Axis; center?: Vec3; angle?: Num };

export interface Part {
  id: string;
  name: string;
  role?: string;
  shapes: Shape[];
  cut?: Shape[];
  mirror?: "x" | "z" | null;
  array?: ArraySpec | null;
  smooth?: number;
  color: string;
  finish: Finish;
  pivot?: Vec3;
  /** translation applied after rotate/scale (expressions allowed) */
  move?: Vec3;
  rotate?: Vec3;
  scale?: Vec3;
  /** expression; the part is shown when it evaluates above 0.5 */
  visible?: Num;
  /** id of the part this one is attached to: its pivot follows the parent's transform */
  on?: string;
  /** "surface": its pieces are moved onto the parent's surface in Blender (confetti, spots, eyes) */
  stick?: "surface" | "none";
  /**
   * "parent": moves, turns and sizes exactly with its parent ("on"), ignoring its own
   * transform. Compiler-written for fills that must stay inside their container.
   */
  follow?: "parent";
}

export type ParamKind = "length" | "angle" | "count" | "factor" | "toggle";

export interface Param {
  id: string;
  label: string;
  kind: ParamKind;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  /** part ids this parameter changes (computed from expressions if omitted) */
  affects?: string[];
  description?: string;
}

export interface Feature {
  text: string;
  parts: string[];
}

export interface Ambiguity {
  question: string;
  options: { label: string; description: string }[];
}

export interface Plan {
  subject: string;
  title: string;
  view: "side" | "front" | "top" | "three_quarter";
  /** "z" when the drawing is a top view (gravity points into the page) */
  up?: "y" | "z";
  /**
   * Build from cleaned-up strokes (straight lines, exact circles, equal legs) rather than
   * the exact hand-drawn ones. Absent means true. The original strokes are always kept.
   */
  clean?: boolean;
  features: Feature[];
  ambiguity?: Ambiguity | null;
  params: Param[];
  parts: Part[];
}

/** One part with every number evaluated: what the Blender worker receives. */
export interface ConcretePart {
  id: string;
  /** "make it real" geometry treatment (Blender), absent for the plain build */
  style?: { surface: "as_drawn" | "smooth" | "bevel" | "organic" | "foliage" | "facets"; seed: number };
  shapes: Record<string, unknown>[];
  cut?: Record<string, unknown>[];
  mirror?: "x" | "z" | null;
  array?: Record<string, unknown> | null;
  smooth: number;
  material: { color: string; finish: Finish };
  pivot?: [number, number, number];
  move?: [number, number, number];
  rotate?: [number, number, number];
  scale?: [number, number, number];
  visible: boolean;
  /** the parent's resolved shapes and transform, when this part's pieces stick to its surface */
  stick?: Record<string, unknown>;
}

/** Metadata the browser needs for one part (from the same asset revision). */
export interface PartManifest {
  id: string;
  name: string;
  role?: string;
  rev: number;
  glb: string;
  color: string;
  finish: Finish;
  mirror?: "x" | "z" | null;
  pivot?: [number, number, number];
  move?: [number, number, number];
  rotate?: [number, number, number];
  scale?: [number, number, number];
  visible: boolean;
  on?: string;
  /** transform expressions, so the browser can preview parameter changes instantly */
  xf: { pivot?: Num[]; move?: Num[]; rotate?: Num[]; scale?: Num[]; on?: string; follow?: "parent" };
  params: string[];
  errors?: string[];
}

export interface ObjectManifest {
  id: string;
  rev: number;
  title: string;
  subject: string;
  view: Plan["view"];
  up: "y" | "z";
  features: (Feature & { status?: "kept" | "partial" | "missing" })[];
  ambiguity?: Ambiguity | null;
  params: (Param & { transformOnly: boolean })[];
  values: Record<string, number>;
  parts: PartManifest[];
  sketch: { strokes: Stroke[] };
  /** built from cleaned-up strokes ("Clean") or the exact hand-drawn ones ("Hand-drawn") */
  clean?: boolean;
  createdAt: number;
  /** current look ("sketch" = as built from the drawing) */
  style?: import("./look.ts").Style;
  /** per-part real-world look and motion, once chosen */
  look?: import("./look.ts").ObjectLook | null;
}

export interface Stroke {
  id: string;
  /** normalized drawing coordinates, y up, longest side spans -1..1 */
  points: [number, number][];
  /** what the line is, when the app knows (a body part found by the photo picker's pose detector) */
  label?: string;
  /** a limb's full thickness, drawing units */
  width?: number;
}
