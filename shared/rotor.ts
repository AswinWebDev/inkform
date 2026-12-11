/**
 * Parts that spin together. A fan or propeller is drawn as a hub and separate blades;
 * spun one by one, each blade turns about its own middle and the fan falls apart. Here
 * spinning parts on the same axis that touch (or are attached with "on") form one rotor,
 * together with a small part they all touch (the hub) and the parts attached to a member
 * that don't move by themselves (a blade's tip cap). The rotor turns about the centre of
 * its hub at the hub's speed. Pure and shared by the viewer and the animated GLB export.
 */
import type { PartMotion } from "./look.ts";

export type V3 = [number, number, number];

export interface RotorPart {
  id: string;
  on?: string;
  /** box in the object's frame (drawing frame: x right, y up, z toward the viewer) */
  lo: V3;
  hi: V3;
  motion: PartMotion;
  /** the person picked this part's axis themselves: keep it */
  fixedAxis?: boolean;
}

export interface Rotor {
  /** a point on the spin axis: the hub's centre */
  centre: V3;
  /** the hub's motion, shared by every member so they turn as one */
  motion: PartMotion;
  members: string[];
  hub: string;
}

const size = (p: RotorPart) => Math.max(p.hi[0] - p.lo[0], p.hi[1] - p.lo[1], p.hi[2] - p.lo[2]);
const centreOf = (p: RotorPart): V3 => [(p.lo[0] + p.hi[0]) / 2, (p.lo[1] + p.hi[1]) / 2, (p.lo[2] + p.hi[2]) / 2];

function touches(a: RotorPart, b: RotorPart): boolean {
  const tol = 0.06 * Math.max(size(a), size(b)) + 1e-4;
  for (let k = 0; k < 3; k++) if (a.lo[k]! - tol > b.hi[k]! || b.lo[k]! - tol > a.hi[k]!) return false;
  return true;
}

export function spinRotors(parts: RotorPart[]): Map<string, Rotor> {
  const byId = new Map(parts.map((p) => [p.id, p]));
  const parent = new Map(parts.map((p) => [p.id, p.id]));
  const find = (id: string): string => {
    let r = id;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(id, r);
    return r;
  };
  const union = (a: string, b: string) => parent.set(find(a), find(b));
  const spins = parts.filter((p) => p.motion.kind === "spin");
  const still = parts.filter((p) => p.motion.kind === "none");
  /** axis each joined part turns about */
  const axisOf = new Map<string, PartMotion["axis"]>(spins.map((p) => [p.id, p.motion.axis]));

  // spinning parts on one axis that touch or hang off each other
  for (let i = 0; i < spins.length; i++)
    for (let j = i + 1; j < spins.length; j++) {
      const [a, b] = [spins[i]!, spins[j]!];
      if (a.motion.axis !== b.motion.axis) continue;
      if (touches(a, b) || a.on === b.id || b.on === a.id) union(a.id, b.id);
    }
  // a still part that several spinning parts meet at (a hub), no bigger than they are
  for (const x of still) {
    for (const axis of ["x", "y", "z"] as const) {
      const at = spins.filter((s) => s.motion.axis === axis && (touches(s, x) || s.on === x.id));
      if (at.length >= 2 && size(x) <= 1.2 * Math.max(...at.map(size))) {
        for (const s of at) union(s.id, x.id);
        axisOf.set(x.id, axis);
        break;
      }
    }
  }
  // still parts attached to a member come along (a tip cap on a blade)
  for (let changed = true; changed; ) {
    changed = false;
    for (const x of still) {
      if (axisOf.has(x.id) || !x.on || !axisOf.has(x.on)) continue;
      union(x.id, x.on);
      axisOf.set(x.id, axisOf.get(x.on)!);
      changed = true;
    }
  }

  const groups = new Map<string, string[]>();
  for (const id of axisOf.keys()) {
    const r = find(id);
    groups.set(r, [...(groups.get(r) ?? []), id]);
  }
  const out = new Map<string, Rotor>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const ps = members.map((id) => byId.get(id)!);
    // the hub: what others are attached to, else the member nearest the middle of them all
    const holders = ps.filter((p) => ps.filter((q) => q.on === p.id).length >= 2);
    const cs = ps.map(centreOf);
    const mid: V3 = [0, 1, 2].map((k) => cs.reduce((s, c) => s + c[k]!, 0) / cs.length) as V3;
    const near = (p: RotorPart) => Math.hypot(...centreOf(p).map((v, k) => v - mid[k]!));
    const hub = holders[0] ?? ps.reduce((a, b) => (near(b) < near(a) ? b : a));
    let motion = hub.motion.kind === "spin" ? hub.motion : ps.find((p) => p.motion.kind === "spin")!.motion;
    // a rotor turns about its thinnest side (blades drawn facing you spin about z), whatever the
    // model guessed from the name ("ceiling fan": y); only when that side is clearly thinnest
    if (!ps.some((p) => p.fixedAxis)) {
      const ext = [0, 1, 2].map((k) => Math.max(...ps.map((p) => p.hi[k]!)) - Math.min(...ps.map((p) => p.lo[k]!)));
      const order = [0, 1, 2].sort((a, b) => ext[a]! - ext[b]!);
      if (ext[order[0]!]! < 0.5 * ext[order[1]!]!) motion = { ...motion, axis: (["x", "y", "z"] as const)[order[0]!]! };
    }
    const rotor: Rotor = { centre: centreOf(hub), motion, members, hub: hub.id };
    for (const id of members) out.set(id, rotor);
  }
  return out;
}
