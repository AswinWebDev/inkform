import { useSyncExternalStore } from "react";
import type * as THREE from "three";

/**
 * Mesh registry: which meshes belong to which part, so the outline effect can
 * highlight the hovered and selected parts, and object groups so the camera
 * can frame them.
 */
/** Page load time: things already present right after load appear without animation. */
export const PAGE_START = performance.now();
export const isRestoring = () => performance.now() - PAGE_START < 3500;

const meshes = new Map<string, THREE.Object3D[]>();
export const objectGroups = new Map<string, THREE.Group>();
let version = 0;
const listeners = new Set<() => void>();

function bump() {
  version++;
  for (const l of listeners) l();
}

export function registerPart(objKey: string, partId: string, list: THREE.Object3D[]) {
  meshes.set(`${objKey}:${partId}`, list);
  bump();
}

export function unregisterPart(objKey: string, partId: string) {
  if (meshes.delete(`${objKey}:${partId}`)) bump();
}

export function partMeshes(objKey: string, partIds: string[] | "all"): THREE.Object3D[] {
  if (partIds === "all") {
    const out: THREE.Object3D[] = [];
    for (const [k, v] of meshes) if (k.startsWith(`${objKey}:`)) out.push(...v);
    return out;
  }
  return partIds.flatMap((id) => meshes.get(`${objKey}:${id}`) ?? []);
}

export function useRegistryVersion(): number {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => version,
  );
}
