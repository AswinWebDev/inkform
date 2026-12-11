import { useEffect, useState } from "react";
import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { Finish } from "../../shared/plan.ts";

const loader = new GLTFLoader();
const cache = new Map<string, Promise<GLTF>>();

export function loadGLTF(url: string): Promise<GLTF> {
  let p = cache.get(url);
  if (!p) {
    p = loader.loadAsync(url);
    cache.set(url, p);
    p.catch(() => cache.delete(url));
    if (cache.size > 400) {
      const first = cache.keys().next().value;
      if (first) cache.delete(first);
    }
  }
  return p;
}

/**
 * Returns the most recently *loaded* scene for a changing URL: while a new
 * GLB is in flight the previous one stays on screen, so geometry updates
 * never flicker.
 */
export function useLatestGLTF(url: string | undefined): { scene: THREE.Object3D | null; loadedUrl: string | null; error: boolean } {
  const [state, setState] = useState<{ scene: THREE.Object3D | null; loadedUrl: string | null; error: boolean }>({
    scene: null,
    loadedUrl: null,
    error: false,
  });
  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    loadGLTF(url)
      .then((gltf) => {
        if (cancelled) return;
        setState({ scene: gltf.scene.clone(true), loadedUrl: url, error: false });
      })
      .catch(() => {
        if (!cancelled) setState((s) => ({ ...s, error: true }));
      });
    return () => {
      cancelled = true;
    };
  }, [url]);
  return state;
}

// Mirrors blender/worker.py FINISHES so the viewer matches the exported GLB.
const FINISH_PARAMS: Record<Finish, Partial<THREE.MeshPhysicalMaterialParameters>> = {
  matte: { metalness: 0, roughness: 0.85 },
  satin: { metalness: 0, roughness: 0.5 },
  glossy: { metalness: 0, roughness: 0.22, clearcoat: 0.6, clearcoatRoughness: 0.15 },
  ceramic: { metalness: 0, roughness: 0.14, clearcoat: 0.8, clearcoatRoughness: 0.08 },
  metal: { metalness: 1, roughness: 0.32 },
  chrome: { metalness: 1, roughness: 0.06 },
  glass: { metalness: 0, roughness: 0.04, transmission: 1, thickness: 0.25, ior: 1.45, transparent: false },
  wood: { metalness: 0, roughness: 0.62 },
  rubber: { metalness: 0, roughness: 0.92 },
  fabric: { metalness: 0, roughness: 0.95, sheen: 0.6, sheenRoughness: 0.8 },
  glow: { metalness: 0, roughness: 0.4, emissiveIntensity: 1.6 },
};

const materials = new Map<string, THREE.MeshPhysicalMaterial>();

export function partMaterial(color: string, finish: Finish): THREE.MeshPhysicalMaterial {
  const key = `${color}|${finish}`;
  let m = materials.get(key);
  if (!m) {
    const params = FINISH_PARAMS[finish] ?? FINISH_PARAMS.satin;
    m = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(color), ...params });
    if (finish === "glow") m.emissive = new THREE.Color(color);
    if (finish === "wood") m.sheen = 0.2;
    m.envMapIntensity = 1;
    materials.set(key, m);
  }
  return m;
}

export const FINISH_SWATCH_CSS: Record<Finish, string> = {
  matte: "radial-gradient(circle at 35% 30%, #d9d5cf, #9a958d 70%)",
  satin: "radial-gradient(circle at 35% 30%, #f1eee9, #a9a39a 65%, #7d776e)",
  glossy: "radial-gradient(circle at 32% 28%, #fff 0 8%, #d8d3cc 14%, #8e887f 70%)",
  ceramic: "radial-gradient(circle at 30% 26%, #fff 0 10%, #ece8e1 18%, #b9b2a7 72%)",
  metal: "linear-gradient(135deg, #f4f4f4, #8d9198 45%, #e0e2e5 60%, #6f737a)",
  chrome: "linear-gradient(135deg, #ffffff, #5f6670 40%, #f6f7f8 55%, #3d434b 80%)",
  glass: "radial-gradient(circle at 30% 28%, rgba(255,255,255,.95) 0 10%, rgba(170,215,240,.55) 20%, rgba(90,150,190,.5) 75%)",
  wood: "repeating-linear-gradient(100deg, #b07a46 0 4px, #c99560 4px 9px, #a36d3c 9px 12px)",
  rubber: "radial-gradient(circle at 35% 30%, #5b5b5b, #232323 70%)",
  fabric: "repeating-linear-gradient(45deg, #c9c2b8 0 2px, #b3aba0 2px 4px)",
  glow: "radial-gradient(circle, #fff7d6 0 20%, #ffd25e 45%, rgba(255,170,40,.25) 75%)",
};
