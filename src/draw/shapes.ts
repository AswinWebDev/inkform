/**
 * Shape tools for the drawing pad (Paint-style): a drag from `a` to `b` becomes a dense,
 * closed point list with exact corners, so the server sees an ordinary stroke and its
 * clean-up (shared/cleanup.ts) recognises the shape exactly. Pad pixels, y down.
 */
import { unitOutline, type OutlineName } from "../../shared/outlines.ts";

export type Pt = [number, number];
export type ShapeTool = "line" | "rect" | "roundrect" | "ellipse" | "triangle" | "diamond" | "star" | "heart" | "polygon";

export const SHAPE_TOOLS: { id: ShapeTool; label: string; key: string }[] = [
  { id: "line", label: "Line", key: "l" },
  { id: "rect", label: "Rectangle", key: "r" },
  { id: "roundrect", label: "Rounded rectangle", key: "u" },
  { id: "ellipse", label: "Ellipse (Shift: circle)", key: "o" },
  { id: "triangle", label: "Triangle", key: "t" },
  { id: "polygon", label: "Polygon: click the corners, click the first one to close", key: "g" },
  { id: "diamond", label: "Diamond", key: "d" },
  { id: "star", label: "Star", key: "s" },
  { id: "heart", label: "Heart", key: "h" },
];

export interface DragOptions {
  /** Shift: squares, circles, lines in 45° steps */
  square?: boolean;
  /** Alt: the drag starts at the shape's centre */
  fromCenter?: boolean;
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The box a drag spans. */
export function dragBox(a: Pt, b: Pt, opts: DragOptions = {}): Box {
  let dx = b[0] - a[0];
  let dy = b[1] - a[1];
  if (opts.square) {
    const m = Math.max(Math.abs(dx), Math.abs(dy));
    dx = (dx < 0 ? -1 : 1) * m;
    dy = (dy < 0 ? -1 : 1) * m;
  }
  if (opts.fromCenter) return { x0: a[0] - Math.abs(dx), x1: a[0] + Math.abs(dx), y0: a[1] - Math.abs(dy), y1: a[1] + Math.abs(dy) };
  return { x0: Math.min(a[0], a[0] + dx), x1: Math.max(a[0], a[0] + dx), y0: Math.min(a[1], a[1] + dy), y1: Math.max(a[1], a[1] + dy) };
}

/** A line's far end; with Shift it snaps to the nearest 45° direction. */
export function lineEnd(a: Pt, b: Pt, snap = false): Pt {
  if (!snap) return b;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const step = Math.PI / 4;
  const ang = Math.round(Math.atan2(b[1] - a[1], b[0] - a[0]) / step) * step;
  return [r1(a[0] + Math.cos(ang) * len), r1(a[1] + Math.sin(ang) * len)];
}

/** Points every `step` pixels along the polygon; corners stay exact. */
export function densify(pts: Pt[], closed: boolean, step = 6): Pt[] {
  if (pts.length < 2) return pts.map((p) => [r1(p[0]), r1(p[1])]);
  const out: Pt[] = [];
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const k = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let j = 0; j < k; j++) out.push([r1(a[0] + ((b[0] - a[0]) * j) / k), r1(a[1] + ((b[1] - a[1]) * j) / k)]);
  }
  const last = closed ? pts[0]! : pts[pts.length - 1]!;
  out.push([r1(last[0]), r1(last[1])]);
  return out;
}

const OUTLINE_OF: Partial<Record<ShapeTool, OutlineName>> = {
  ellipse: "circle",
  roundrect: "rounded_rect",
  diamond: "diamond",
  star: "star",
  heart: "heart",
};

/** A named outline (-1..1, y up) stretched over the box (y down). */
function fitOutline(name: OutlineName, box: Box, opts?: { round?: number; n?: number }): Pt[] {
  const w = box.x1 - box.x0;
  const h = box.y1 - box.y0;
  return unitOutline(name, opts).map(([u, v]) => [box.x0 + ((u + 1) / 2) * w, box.y0 + (1 - (v + 1) / 2) * h] as Pt);
}

/**
 * The stroke a shape drag makes, as [x, y, pressure] points; null while the drag is
 * too small to be meant (a click).
 */
export function shapePoints(tool: Exclude<ShapeTool, "polygon">, a: Pt, b: Pt, opts: DragOptions = {}): number[][] | null {
  if (tool === "line") {
    const end = lineEnd(a, b, opts.square);
    const from: Pt = opts.fromCenter ? [2 * a[0] - end[0], 2 * a[1] - end[1]] : a;
    if (Math.hypot(end[0] - from[0], end[1] - from[1]) < 4) return null;
    return withPressure(densify([from, end], false));
  }
  const box = dragBox(a, b, opts);
  if (box.x1 - box.x0 < 4 || box.y1 - box.y0 < 4) return null;
  let corners: Pt[];
  switch (tool) {
    case "rect":
      corners = [
        [box.x0, box.y0],
        [box.x1, box.y0],
        [box.x1, box.y1],
        [box.x0, box.y1],
      ];
      break;
    case "triangle":
      corners = [
        [(box.x0 + box.x1) / 2, box.y0],
        [box.x1, box.y1],
        [box.x0, box.y1],
      ];
      break;
    case "ellipse": {
      // enough points that a big circle stays round
      const n = Math.max(48, Math.min(160, Math.round((box.x1 - box.x0 + box.y1 - box.y0) / 6)));
      corners = fitOutline("circle", box, { n });
      break;
    }
    case "roundrect":
      corners = fitOutline("rounded_rect", box, { round: 0.3 });
      break;
    default:
      corners = fitOutline(OUTLINE_OF[tool]!, box);
  }
  return withPressure(densify(corners, true));
}

/** A closed polygon through the clicked corners. */
export function polygonPoints(corners: Pt[]): number[][] | null {
  if (corners.length < 3) return null;
  return withPressure(densify(corners, true));
}

/** Moves every point of a stroke by (dx, dy). */
export function translatePoints(points: number[][], dx: number, dy: number): number[][] {
  return points.map((p) => [r1(p[0]! + dx), r1(p[1]! + dy), ...p.slice(2)]);
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const withPressure = (pts: Pt[]) => pts.map(([x, y]) => [x, y, 0.5]);
