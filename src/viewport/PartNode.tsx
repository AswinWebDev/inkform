import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { partMotionAt, type PartLook, type PartMotion, type Style } from "../../shared/look.ts";
import type { PartManifest } from "../../shared/plan.ts";
import type { PartTransform } from "../../shared/transform.ts";
import { useLatestGLTF } from "./assets.ts";
import { lookMaterial } from "./looks.ts";
import { isRestoring, registerPart, unregisterPart } from "./registry.ts";

const D2R = Math.PI / 180;

function applyNodeTransform(node: THREE.Object3D | undefined, t: PartTransform) {
  if (!node) return;
  node.position.set(t.pivot[0] + t.move[0], t.pivot[1] + t.move[1], t.pivot[2] + t.move[2]);
  // Blender "XYZ" Euler (Rz·Ry·Rx) == three.js order "ZYX"
  node.rotation.set(t.rotate[0] * D2R, t.rotate[1] * D2R, t.rotate[2] * D2R, "ZYX");
  node.scale.set(t.scale[0], t.scale[1], t.scale[2]);
}

const AXES = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
const tmpObj = new THREE.Object3D();
const tmpM = new THREE.Matrix4();
const tmpR = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpV = new THREE.Vector3();

/** Composes a node's base transform with its motion at time t (also used by the GLB exporter). */
export function animatedMatrix(t: PartTransform, motion: PartMotion, time: number, phase: number, centre: THREE.Vector3, size: number, out: THREE.Matrix4) {
  applyNodeTransform(tmpObj, t);
  tmpObj.updateMatrix();
  out.copy(tmpObj.matrix);
  const m = partMotionAt(motion, time, phase);
  if (m.angle) {
    tmpR.makeRotationFromQuaternion(tmpQ.setFromAxisAngle(AXES[m.axis], m.angle));
    if (m.aboutCentre) out.multiply(tmpM.makeTranslation(centre.x, centre.y, centre.z)).multiply(tmpR).multiply(tmpM.makeTranslation(-centre.x, -centre.y, -centre.z));
    else out.multiply(tmpR);
  }
  if (m.lift) out.multiply(tmpM.makeTranslation(0, m.lift * size * 4, 0));
  if (m.grow !== 1) out.multiply(tmpM.makeTranslation(centre.x, centre.y, centre.z)).multiply(tmpM.makeScale(m.grow, m.grow, m.grow)).multiply(tmpM.makeTranslation(-centre.x, -centre.y, -centre.z));
  return out;
}

/** Same phase for a mirrored pair (they flap together), different per part. */
export function phaseOf(id: string) {
  return ([...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 11) % 628) / 100;
}

export function PartNode({
  objKey,
  part,
  transform,
  onLoaded,
  style,
  look,
  motion,
  animate,
}: {
  objKey: string;
  part: PartManifest;
  transform: PartTransform | undefined;
  onLoaded?: () => void;
  style?: Style;
  look?: PartLook;
  motion?: PartMotion;
  animate?: boolean;
}) {
  const { scene, loadedUrl } = useLatestGLTF(part.glb);
  const pop = useRef<THREE.Group>(null);
  // fresh parts pop in; parts restored with the page just appear
  const popState = useRef({ t: isRestoring() ? 1 : 0 });
  const hasColors = useMemo(() => {
    let found = false;
    scene?.traverse((o) => {
      const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
      if (g?.attributes?.color) found = true;
    });
    return found;
  }, [scene]);
  const material = lookMaterial(style, part.color, part.finish, look, hasColors);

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

  const moving = !!(animate && motion && motion.kind !== "none");
  useEffect(() => {
    if (!transform) return;
    for (const n of nodes) applyNodeTransform(n, transform);
  }, [nodes, transform, moving]);

  // motion: the part's centre (for spins) and size in its own frame
  const frame = useMemo(() => {
    const box = new THREE.Box3();
    for (const n of nodes) {
      n.traverse((c) => {
        const g = (c as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
        if (!g) return;
        if (!g.boundingBox) g.computeBoundingBox();
        box.union(g.boundingBox!);
      });
      break; // the original's geometry is enough (the twin shares it)
    }
    if (box.isEmpty()) return { centre: new THREE.Vector3(), size: 0.2 };
    return { centre: box.getCenter(new THREE.Vector3()), size: box.getSize(tmpV).length() / 2 };
  }, [nodes]);
  const phase = phaseOf(part.id);
  const mat = useRef(new THREE.Matrix4());
  useFrame(({ clock }) => {
    if (!moving || !transform || !motion) return;
    animatedMatrix(transform, motion, clock.elapsedTime, phase, frame.centre, frame.size, mat.current);
    for (const n of nodes) mat.current.decompose(n.position, n.quaternion, n.scale);
  });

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
