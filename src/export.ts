/**
 * Exports what is on screen: one object or the whole scene, with placement,
 * sizes and paint exactly as shown. GLB / USDZ / OBJ / STL are written in the
 * browser from the live three.js scene; .blend comes from the server's Blender.
 */
import * as THREE from "three";
import { effectiveObjectMotion, effectivePartMotion, objectMotionAt } from "../shared/look.ts";
import { computeTransforms } from "../shared/transform.ts";
import { getObject, useStore, type SceneObject } from "./state/store.ts";
import { spinRotors, type RotorPart, type V3 } from "../shared/rotor.ts";
import { animatedMatrix, baseMatrix, mirrorOf, phaseOf, rotorMatrix } from "./viewport/PartNode.tsx";
import { objectGroups } from "./viewport/registry.ts";

export type ExportFormat = "glb" | "usdz" | "obj" | "stl" | "blend";

export const EXPORT_FORMATS: { id: ExportFormat; label: string; note: string }[] = [
  { id: "glb", label: "GLB", note: "Games, web, Blender, Unity" },
  { id: "usdz", label: "USDZ", note: "iPhone & iPad AR" },
  { id: "obj", label: "OBJ", note: "Any 3D app" },
  { id: "stl", label: "STL", note: "3D printing" },
  { id: "blend", label: "Blender", note: ".blend file, one object" },
];

function fileName(title: string) {
  return (title || "inkform").replace(/[^A-Za-z0-9 _-]/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "inkform";
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

const FPS = 24;

/**
 * Animation clips for objects that are animating: their motions sampled from
 * the same functions the viewer plays (`objectMotionAt`, `animatedMatrix`).
 * Node names are made unique per object so tracks bind to the right part.
 */
function motionClips(root: THREE.Group, objects: { o: SceneObject; copy: THREE.Object3D; index: number }[]): THREE.AnimationClip[] {
  const tracks: THREE.KeyframeTrack[] = [];
  let duration = 4;
  for (const { o, copy, index } of objects) {
    if (!o.animate) continue;
    const speed = o.motion?.speed ?? 1;
    const kind = effectiveObjectMotion(o.look, o.motion);
    if (kind === "turntable") duration = Math.max(duration, 1 / (0.12 * speed));
    // object motion: the group between placement and parts
    const motion = copy.children[0]?.children[0];
    if (motion && kind !== "none") {
      motion.name = `o${index}_motion`;
      const box = new THREE.Box3().setFromObject(copy);
      const size = Math.max(box.getSize(new THREE.Vector3()).y, 0.3);
      const times: number[] = [];
      const pos: number[] = [];
      const quat: number[] = [];
      const scl: number[] = [];
      const n = Math.round(duration * FPS);
      for (let i = 0; i <= n; i++) {
        const t = i / FPS;
        const m = objectMotionAt(kind, t, size, speed);
        times.push(t);
        pos.push(0, m.y, 0);
        const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(m.roll, m.yaw, m.pitch));
        quat.push(q.x, q.y, q.z, q.w);
        scl.push(1 + (1 - m.squash) * 0.5, m.squash, 1 + (1 - m.squash) * 0.5);
      }
      tracks.push(new THREE.VectorKeyframeTrack(`${motion.name}.position`, times, pos));
      tracks.push(new THREE.QuaternionKeyframeTrack(`${motion.name}.quaternion`, times, quat));
      tracks.push(new THREE.VectorKeyframeTrack(`${motion.name}.scale`, times, scl));
    }
    // part motions
    const transforms = computeTransforms(o.parts.map((p) => ({ id: p.id, ...p.xf })), o.values);
    const info = o.parts.map((p) => {
      // the part's node and its mirrored twin (meshes carry their part id; names were made friendly)
      const nodes: THREE.Object3D[] = [];
      copy.traverse((c) => {
        if ((c as THREE.Mesh).isMesh && c.userData.partId === p.id) nodes.push(c);
      });
      const geoBox = new THREE.Box3();
      nodes[0]?.traverse((c) => {
        const g = (c as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
        if (g) {
          if (!g.boundingBox) g.computeBoundingBox();
          geoBox.union(g.boundingBox!);
        }
      });
      return { p, nodes, geoBox, t0: transforms.get(p.id), pm: effectivePartMotion(o.look?.parts[p.id], o.motion, p.id) };
    });
    // the same rotors the viewer plays (a fan's blades turn about its hub)
    const rotorParts: RotorPart[] = [];
    for (const { p, nodes, geoBox, t0, pm } of info) {
      if (!t0 || !nodes.length || geoBox.isEmpty()) continue;
      const box = new THREE.Box3();
      for (const node of nodes) {
        const m = baseMatrix(t0, new THREE.Matrix4());
        const mir = mirrorOf(node);
        if (mir) m.premultiply(mir);
        box.union(geoBox.clone().applyMatrix4(m));
      }
      rotorParts.push({ id: p.id, on: p.on, lo: box.min.toArray() as V3, hi: box.max.toArray() as V3, motion: pm, fixedAxis: !!o.motion?.parts?.[p.id]?.axis });
    }
    const rotors = spinRotors(rotorParts);
    for (const { p, nodes, geoBox, t0, pm } of info) {
      const rotor = rotors.get(p.id);
      if ((pm.kind === "none" && !rotor) || !t0 || !nodes.length) continue;
      const centre = geoBox.isEmpty() ? new THREE.Vector3() : geoBox.getCenter(new THREE.Vector3());
      const size = geoBox.isEmpty() ? 0.2 : geoBox.getSize(new THREE.Vector3()).length() / 2;
      const n = Math.round(duration * FPS);
      const m = new THREE.Matrix4();
      const P = new THREE.Vector3();
      const Q = new THREE.Quaternion();
      const S = new THREE.Vector3();
      for (const [k, node] of nodes.entries()) {
        const mir = rotor ? mirrorOf(node) : undefined;
        const times: number[] = [];
        const pos: number[] = [];
        const quat: number[] = [];
        const scl: number[] = [];
        for (let i = 0; i <= n; i++) {
          const t = i / FPS;
          if (rotor) rotorMatrix(t0, rotor, t, m, mir);
          else animatedMatrix(t0, pm, t, phaseOf(p.id), centre, size, m);
          m.decompose(P, Q, S);
          times.push(t);
          pos.push(P.x, P.y, P.z);
          quat.push(Q.x, Q.y, Q.z, Q.w);
          scl.push(S.x, S.y, S.z);
        }
        node.name = `o${index}_${p.id}_${k}`;
        tracks.push(new THREE.VectorKeyframeTrack(`${node.name}.position`, times, pos));
        tracks.push(new THREE.QuaternionKeyframeTrack(`${node.name}.quaternion`, times, quat));
        tracks.push(new THREE.VectorKeyframeTrack(`${node.name}.scale`, times, scl));
      }
    }
  }
  return tracks.length ? [new THREE.AnimationClip("Inkform motion", duration, tracks)] : [];
}

/** A clean copy of the chosen objects: real part meshes only, no ink overlay. */
function exportRoot(keys: string[], centre: boolean): THREE.Group {
  const root = new THREE.Group();
  root.name = "Inkform";
  const animated: { o: SceneObject; copy: THREE.Object3D; index: number }[] = [];
  for (const [index, key] of keys.entries()) {
    const src = objectGroups.get(key);
    const o = getObject(key);
    if (!src || !o) continue;
    src.updateWorldMatrix(true, true);
    const copy = src.clone(true);
    copy.name = o.title || "Object";
    const drop: THREE.Object3D[] = [];
    copy.traverse((c) => {
      const m = c as THREE.Mesh;
      if (m.isMesh && !m.userData.partId) drop.push(m);
      if (m.isMesh && m.userData.partId) {
        const part = o.parts.find((p) => p.id === m.userData.partId);
        if (part) m.name = part.name;
        if (part && !part.visible) drop.push(m);
      }
    });
    for (const d of drop) d.removeFromParent();
    if (centre) copy.position.set(0, 0, 0);
    root.add(copy);
    animated.push({ o, copy, index });
  }
  root.updateMatrixWorld(true);
  root.userData.animations = motionClips(root, animated);
  return root;
}

export async function exportScene(format: ExportFormat, onlyKey?: string): Promise<void> {
  const objects = useStore.getState().objects.filter((o) => o.status === "ready");
  const keys = onlyKey ? [onlyKey] : objects.map((o) => o.key);
  if (!keys.length) throw new Error("Build something first, then export it.");
  const title = onlyKey ? (getObject(onlyKey)?.title ?? "object") : objects.length === 1 ? objects[0]!.title : "inkform-scene";
  const name = fileName(title);

  if (format === "blend") {
    const o = getObject(onlyKey ?? keys[0]!);
    if (!o?.id) throw new Error("This object isn't saved yet.");
    const a = document.createElement("a");
    a.href = `/api/objects/${o.id}/export.blend`;
    a.download = `${name}.blend`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }

  const root = exportRoot(keys, !!onlyKey);
  // clips travel separately: userData would be written into the file as metadata
  const clips = (root.userData.animations as THREE.AnimationClip[] | undefined) ?? [];
  delete root.userData.animations;
  switch (format) {
    case "glb": {
      const { GLTFExporter } = await import("three/examples/jsm/exporters/GLTFExporter.js");
      const data = await new GLTFExporter().parseAsync(root, { binary: true, animations: clips });
      download(new Blob([data as ArrayBuffer], { type: "model/gltf-binary" }), `${name}.glb`);
      break;
    }
    case "usdz": {
      const { USDZExporter } = await import("three/examples/jsm/exporters/USDZExporter.js");
      const data = await new USDZExporter().parseAsync(root);
      download(new Blob([data], { type: "model/vnd.usdz+zip" }), `${name}.usdz`);
      break;
    }
    case "obj": {
      const { OBJExporter } = await import("three/examples/jsm/exporters/OBJExporter.js");
      download(new Blob([new OBJExporter().parse(root)], { type: "text/plain" }), `${name}.obj`);
      break;
    }
    case "stl": {
      const { STLExporter } = await import("three/examples/jsm/exporters/STLExporter.js");
      const data = new STLExporter().parse(root, { binary: true }) as DataView;
      download(new Blob([data.buffer as ArrayBuffer], { type: "model/stl" }), `${name}.stl`);
      break;
    }
  }
}
