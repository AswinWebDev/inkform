import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import type { PartManifest } from "../../shared/plan.ts";
import type { PartTransform } from "../../shared/transform.ts";
import { partMaterial, useLatestGLTF } from "./assets.ts";
import { isRestoring, registerPart, unregisterPart } from "./registry.ts";

const D2R = Math.PI / 180;

function applyNodeTransform(node: THREE.Object3D | undefined, t: PartTransform) {
  if (!node) return;
  node.position.set(t.pivot[0] + t.move[0], t.pivot[1] + t.move[1], t.pivot[2] + t.move[2]);
  // Blender "XYZ" Euler (Rz·Ry·Rx) == three.js order "ZYX"
  node.rotation.set(t.rotate[0] * D2R, t.rotate[1] * D2R, t.rotate[2] * D2R, "ZYX");
  node.scale.set(t.scale[0], t.scale[1], t.scale[2]);
}

export function PartNode({
  objKey,
  part,
  transform,
  onLoaded,
}: {
  objKey: string;
  part: PartManifest;
  transform: PartTransform | undefined;
  onLoaded?: () => void;
}) {
  const { scene, loadedUrl } = useLatestGLTF(part.glb);
  const pop = useRef<THREE.Group>(null);
  // fresh parts pop in; parts restored with the page just appear
  const popState = useRef({ t: isRestoring() ? 1 : 0 });
  const material = partMaterial(part.color, part.finish);

  // nodes that carry the part's transform (original and mirrored twin)
  const nodes = useMemo(() => {
    if (!scene) return [];
    return [scene.getObjectByName(`${part.id}__T`), scene.getObjectByName(`${part.id}__T2`)].filter(Boolean) as THREE.Object3D[];
  }, [scene, part.id]);

  useEffect(() => {
    if (!scene) return;
    const list: THREE.Object3D[] = [];
    scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.partId = part.id;
        mesh.userData.objKey = objKey;
        list.push(mesh);
      }
    });
    registerPart(objKey, part.id, list);
    onLoaded?.();
    return () => unregisterPart(objKey, part.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene, objKey, part.id]);

  useEffect(() => {
    if (!scene) return;
    scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) mesh.material = material;
    });
  }, [scene, material]);

  useEffect(() => {
    if (!transform) return;
    for (const n of nodes) applyNodeTransform(n, transform);
  }, [nodes, transform]);

  // springy pop-in the first time a part appears
  useFrame((_, dt) => {
    const g = pop.current;
    const st = popState.current;
    if (!g || !scene || st.t >= 1) return;
    st.t = Math.min(st.t + dt / 0.55, 1);
    const t = st.t;
    const s = t >= 1 ? 1 : 1 - Math.exp(-6 * t) * Math.cos(9 * t) * 0.9;
    g.scale.setScalar(Math.max(s, 0.001));
  });

  if (!scene || !loadedUrl) return null;
  // pop around the part's own attachment point, not the drawing's origin
  const p = transform ? ([transform.pivot[0] + transform.move[0], transform.pivot[1] + transform.move[1], transform.pivot[2] + transform.move[2]] as const) : ([0, 0, 0] as const);
  return (
    <group
      ref={(g) => {
        pop.current = g;
        if (g && popState.current.t >= 0 && popState.current.t < 1 && g.scale.x === 1 && popState.current.t === 0) g.scale.setScalar(0.001);
      }}
      position={[p[0], p[1], p[2]]}
      visible={part.visible}
    >
      <group position={[-p[0], -p[1], -p[2]]}>
        <primitive object={scene} />
      </group>
    </group>
  );
}
