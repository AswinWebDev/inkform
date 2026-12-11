/**
 * Exports what is on screen: one object or the whole scene, with placement,
 * sizes and paint exactly as shown. GLB / USDZ / OBJ / STL are written in the
 * browser from the live three.js scene; .blend comes from the server's Blender.
 */
import * as THREE from "three";
import { getObject, useStore } from "./state/store.ts";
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

/** A clean copy of the chosen objects: real part meshes only, no ink overlay. */
function exportRoot(keys: string[], centre: boolean): THREE.Group {
  const root = new THREE.Group();
  root.name = "Inkform";
  for (const key of keys) {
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
  }
  root.updateMatrixWorld(true);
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
  switch (format) {
    case "glb": {
      const { GLTFExporter } = await import("three/examples/jsm/exporters/GLTFExporter.js");
      const clips = (root.userData.animations as THREE.AnimationClip[] | undefined) ?? [];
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
