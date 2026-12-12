/**
 * What the vision model writes: for each part, which strokes it is made of and
 * how to build it. The server turns recipes into exact geometry from the
 * person's own lines (see server/plan/compile.ts).
 */
import type { Finish, Shape } from "./plan.ts";

export const MAKES = ["body", "round", "flat", "puff", "fold", "tube", "disc", "ball", "box", "custom"] as const;
export type Make = (typeof MAKES)[number];

export interface Recipe {
  id: string;
  name: string;
  role?: string;
  /** stroke ids this part is drawn with */
  strokes: string[];
  make: Make;
  /** body / round: axis the part runs along ("x" horizontal, "y" vertical) */
  axis?: "x" | "y";
  /** body: cross-section depth as a fraction of the drawn height. ball: depth fraction. puff/box: depth in drawing units */
  depth?: number;
  /** flat / fold: slab thickness. tube: radius. disc: thickness. Drawing units. */
  thickness?: number;
  /** depth position (z) of the part's centre, or of a fold's hinge */
  z?: number;
  /** fold: the edge where the drawn shape attaches and folds out of the page */
  hinge?: "top" | "bottom" | "left" | "right";
  mirror?: "x" | "z" | null;
  /** id of the part this one is attached to */
  on?: string;
  /** "surface": decorations whose pieces sit on the "on" part's surface (confetti, spots, eyes, logos) */
  stick?: "surface" | "none";
  /** which side of the drawn bounding box it attaches/stands on */
  anchor?: "bottom" | "top" | "left" | "right" | "center";
  /** round: hollow vessel (cup, vase) */
  hollow?: boolean;
  color: string;
  finish: Finish;
  /** friendly names for this part's controls, e.g. {"span":"Wingspan"} */
  labels?: Record<string, string>;
  /** custom: explicit shapes for parts that were not drawn */
  shapes?: Shape[];
  /** repeat the part, e.g. legs or wheels */
  array?: { mode: "radial" | "linear"; count: number; step?: [number, number, number]; axis?: "x" | "y" | "z"; center?: [number, number, number] } | null;
  /** body: cross-section shape ("round" = rounded box, for vehicles and furniture) */
  section?: "ellipse" | "round";
  /**
   * Layout the compiler worked out for repeated parts (equal legs on one floor line,
   * a back leg lined up behind its front leg, a leg snapped onto the table top). Relative to
   * the part's own drawn geometry: scale about the centre of its bounding box, then move.
   * Written by the compiler, never by the model.
   */
  fit?: RecipeFit;
}

export interface RecipeFit {
  sx?: number;
  sy?: number;
  dx?: number;
  dy?: number;
}

/** Control keys each recipe offers (ids become `${partId}__${key}`). */
export const RECIPE_CONTROLS: Record<Make, string[]> = {
  body: ["length", "girth"],
  round: ["width", "height"],
  flat: ["size", "thickness"],
  puff: ["size", "puffiness"],
  fold: ["span", "tilt", "sweep"],
  tube: ["thickness", "length", "size"],
  disc: ["size", "thickness"],
  ball: ["size"],
  box: ["width", "height", "depth"],
  custom: ["size"],
};

export const CONTROL_DEFAULT_LABELS: Record<string, string> = {
  length: "Length",
  girth: "Girth",
  width: "Width",
  height: "Height",
  size: "Size",
  thickness: "Thickness",
  puffiness: "Puffiness",
  span: "Span",
  tilt: "Tilt",
  sweep: "Sweep",
  depth: "Depth",
  fill: "Fill level",
};
