/**
 * The math of dragging things in the 3D view, kept free of React so it can be tested
 * (tests/move.test.ts). An object slides along the floor at the height it was grabbed; a part
 * (with Move on) slides in the plane facing the camera. Either way the grabbed point stays under
 * the pointer: the drag is measured where the pointer's ray meets that plane.
 */
import * as THREE from "three";

export type V3 = [number, number, number];

/** True when `id` is `ancestor` or hangs off it ("on"), so it moves with it. */
export function carriedBy(parts: { id: string; on?: string }[], ancestor: string, id: string): boolean {
  const byId = new Map(parts.map((p) => [p.id, p]));
  for (let cur: string | undefined = id, n = 0; cur && n < 64; n++) {
    if (cur === ancestor) return true;
    cur = byId.get(cur)?.on;
  }
  return false;
}

/**
 * The surface a drag slides on, through the grabbed point: the floor's direction for a whole object
 * (it stays on the ground), the plane facing the camera for a part (it keeps its distance from you).
 */
export function slidePlane(kind: "object" | "part", grab: THREE.Vector3, cameraDirection: THREE.Vector3): THREE.Plane {
  const normal = kind === "object" ? new THREE.Vector3(0, 1, 0) : cameraDirection.clone().normalize();
  return new THREE.Plane().setFromNormalAndCoplanarPoint(normal, grab);
}

/** Where a dragged object goes on the floor: its start plus the grabbed point's travel. */
export function objectDragPosition(start: [number, number], grab: THREE.Vector3, hit: THREE.Vector3): [number, number] {
  return [start[0] + hit.x - grab.x, start[1] + hit.z - grab.z];
}

/**
 * The frame a part's move controls live in, for the piece that was hit: the parent of the part's
 * node (`<id>__T`, or `<id>__T2` for its mirrored twin, whose parent flips it). Dragging the twin
 * of a mirrored pair this way moves the pair so the twin follows the pointer.
 */
export function partFrame(hit: THREE.Object3D, fallback: THREE.Object3D): THREE.Object3D {
  for (let cur: THREE.Object3D | null = hit; cur; cur = cur.parent) {
    if (/__T2?$/.test(cur.name) && cur.parent) return cur.parent;
  }
  return fallback;
}

/** The pointer's travel from `grab` to `hit` (world) in a frame, both mapped through its current matrix. */
export function localDelta(frameWorld: THREE.Matrix4, grab: THREE.Vector3, hit: THREE.Vector3): THREE.Vector3 {
  const inv = frameWorld.clone().invert();
  return hit.clone().applyMatrix4(inv).sub(grab.clone().applyMatrix4(inv));
}

/** A part's move controls after a drag of `delta` (drawing units) from their values at the start. */
export function partMoveValues(partId: string, before: Record<string, number>, delta: THREE.Vector3): Record<string, number> {
  const k = (axis: string) => `${partId}__u${axis}`;
  return {
    [k("x")]: (before[k("x")] ?? 0) + delta.x,
    [k("y")]: (before[k("y")] ?? 0) + delta.y,
    [k("z")]: (before[k("z")] ?? 0) + delta.z,
  };
}

/** Arrow-key nudges for a part with Move on, in the drawing's frame: X right, Y up, Z toward you. */
export const NUDGE = { step: 0.02, big: 0.1 } as const;

/** The step one arrow key moves a part: left/right along X, up/down along Y (with Alt: toward / away, Z). */
export function nudgeDelta(key: string, shift: boolean, alt: boolean): V3 | null {
  const s = shift ? NUDGE.big : NUDGE.step;
  switch (key) {
    case "ArrowLeft":
      return [-s, 0, 0];
    case "ArrowRight":
      return [s, 0, 0];
    case "ArrowUp":
      return alt ? [0, 0, -s] : [0, s, 0];
    case "ArrowDown":
      return alt ? [0, 0, s] : [0, -s, 0];
    default:
      return null;
  }
}

/** The middle of a part's box, where its move arrows sit; none for a mirrored pair (its box spans both). */
export function boxCenter(box: { lo: V3; hi: V3 } | undefined, mirror: string | null | undefined): V3 | undefined {
  if (!box || mirror) return undefined;
  return [(box.lo[0] + box.hi[0]) / 2, (box.lo[1] + box.hi[1]) / 2, (box.lo[2] + box.hi[2]) / 2];
}

/**
 * One press of a zoom button: how far to move the camera toward what it looks at (negative = away).
 * A quarter of the distance in; a third out, so one step in and one out land where they started.
 */
export function zoomStep(distance: number, dir: 1 | -1): number {
  return dir > 0 ? distance * 0.25 : -distance / 3;
}
