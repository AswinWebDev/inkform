/**
 * A figure picked from a photo: the browser's pose detector named its strokes ("torso",
 * "left arm", ...; see src/draw/photo/figure.ts). The vision model dresses it with invented
 * clothes (a vest, a belt) but guesses their depth badly, often three times the body's. The
 * torso is built from its stroke with a known depth (drawn width × the body's depth ratio), so
 * clothes on it are clamped to hug it. Only the clothes' own numbers change.
 */
import type { Shape, Stroke } from "../../shared/plan.ts";
import type { Recipe } from "../../shared/recipe.ts";

export const isFigure = (strokes: Stroke[]) => strokes.some((s) => s.label === "torso");

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Clamps the depth of clothes worn on the torso; returns the ids of recipes it changed. */
export function fitFigure(recipes: Recipe[], strokes: Stroke[]): string[] {
  const stroke = strokes.find((s) => s.label === "torso");
  const torso = stroke && recipes.find((r) => r.strokes.includes(stroke.id));
  if (!stroke || !torso) return [];
  const xs = stroke.points.map((p) => p[0]);
  const width = Math.max(...xs) - Math.min(...xs);
  const ratio = torso.make === "body" ? (torso.depth ?? 0.85) : 0.6;
  const depth = width * ratio;
  if (!(depth > 0)) return [];
  const changed: string[] = [];
  for (const rc of recipes) {
    // decorations stuck to a surface already lie on it
    if (rc.make !== "custom" || rc.on !== torso.id || rc.stick === "surface" || !rc.shapes) continue;
    let touched = false;
    rc.shapes = rc.shapes.map((sh): Shape => {
      const s = sh as Shape & Record<string, unknown>;
      if ((s.type === "inflate" || s.type === "extrude") && (s.plane ?? "XY") === "XY" && num(s.depth) && s.depth > depth * 1.35) {
        touched = true;
        return { ...s, depth: r3(depth * 1.3) } as Shape;
      }
      if (s.type === "box" && Array.isArray(s.size) && num(s.size[2]) && s.size[2] > depth * 1.3) {
        touched = true;
        return { ...s, size: [s.size[0], s.size[1], r3(depth * 1.15)] } as Shape;
      }
      // a band around the waist drawn as a round cylinder sticks out front and back: a box hugs it
      if (s.type === "cylinder" && Array.isArray(s.start) && Array.isArray(s.end) && num(s.radius)) {
        const [a, b] = [s.start as unknown[], s.end as unknown[]];
        if (a.length === 3 && b.length === 3 && [...a, ...b].every(num)) {
          const [ax, ay, az] = a as [number, number, number];
          const [bx, by, bz] = b as [number, number, number];
          const upright = Math.abs(ax - bx) < 1e-3 && Math.abs(az - bz) < 1e-3 && Math.abs(ay - by) > 1e-3;
          if (upright && s.radius > depth * 0.65) {
            touched = true;
            return {
              type: "box",
              center: [r3(ax), r3((ay + by) / 2), r3(az)],
              size: [r3(s.radius * 2), r3(Math.abs(ay - by)), r3(depth * 1.15)],
              round: r3(Math.min(0.02, Math.abs(ay - by) / 3)),
            } as Shape;
          }
        }
      }
      return sh;
    });
    if (touched) changed.push(rc.id);
  }
  return changed;
}
