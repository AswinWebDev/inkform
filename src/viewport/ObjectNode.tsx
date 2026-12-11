import { ContactShadows, Line } from "@react-three/drei";
import { useFrame, type ThreeEvent } from "@react-three/fiber";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { normalizeStrokes } from "../../shared/geometry.ts";
import { computeTransforms } from "../../shared/transform.ts";
import {
  commitTransform,
  previewTransform,
  requestFocus,
  select,
  setDragging,
  setHover,
  transformOf,
  useStore,
  type SceneObject,
  type Transform3,
} from "../state/store.ts";
import { PartNode } from "./PartNode.tsx";
import { isRestoring, objectGroups } from "./registry.ts";

const GROUND = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

function partIdOf(o: THREE.Object3D | null): string | null {
  let cur: THREE.Object3D | null = o;
  while (cur) {
    if (cur.userData?.partId) return cur.userData.partId as string;
    if (cur.userData?.sk_part) return cur.userData.sk_part as string;
    cur = cur.parent;
  }
  return null;
}

/** The person's ink, floating in 3D exactly where the parts are built from it. */
function GhostSketch({ object, show }: { object: SceneObject; show: boolean }) {
  const strokes = useMemo(() => {
    if (object.strokes.length) return object.strokes;
    return normalizeStrokes(object.rawStrokes).strokes;
  }, [object.strokes, object.rawStrokes]);
  const lines = useMemo(
    () =>
      strokes
        .filter((s) => s.points.length > 1)
        .map((s) => ({ id: s.id, pts: s.points.map(([x, y]) => new THREE.Vector3(x, y, 0.002)) })),
    [strokes],
  );
  const opacity = useRef(show ? 1 : 0);
  const group = useRef<THREE.Group>(null);
  // unmounted once faded out, so hidden lines never cast contact shadows
  const [mounted, setMounted] = useState(show);
  useEffect(() => {
    if (show) setMounted(true);
  }, [show]);
  useFrame((_, dt) => {
    const target = show ? 1 : 0;
    opacity.current += (target - opacity.current) * Math.min(dt * 4, 1);
    if (!show && opacity.current < 0.02 && mounted) setMounted(false);
    const g = group.current;
    if (!g) return;
    g.traverse((c) => {
      const m = (c as THREE.Mesh).material as THREE.Material & { opacity?: number };
      if (m && "opacity" in m) {
        m.transparent = true;
        m.opacity = opacity.current * 0.9;
      }
    });
  });
  if (!mounted) return null;
  return (
    <group ref={group}>
      {lines.map((l) => (
        <Line key={l.id} points={l.pts} color="#1d1b19" lineWidth={2.6} transparent depthTest={false} renderOrder={10} />
      ))}
    </group>
  );
}

export function ObjectNode({ object, showSketch }: { object: SceneObject; showSketch: boolean }) {
  const outer = useRef<THREE.Group>(null);
  const offset = useRef<THREE.Group>(null);
  const oriented = useRef<THREE.Group>(null);
  const readOnly = useStore((s) => s.readOnly);
  const target = useRef(new THREE.Vector3());
  const centered = useRef(false);
  const [loadTick, setLoadTick] = useState(0);
  const loaded = useRef(new Set<string>());
  const framed = useRef(false);

  const transforms = useMemo(
    () => computeTransforms(object.parts.map((p) => ({ id: p.id, ...p.xf })), object.values),
    [object.parts, object.values],
  );

  // initial placement: the sketch sits on the ground while parts are built
  useEffect(() => {
    const strokes = object.strokes.length ? object.strokes : normalizeStrokes(object.rawStrokes).strokes;
    let minY = Infinity;
    for (const s of strokes) for (const p of s.points) minY = Math.min(minY, p[1]);
    if (!Number.isFinite(minY)) minY = -1;
    if (object.up === "y") target.current.set(0, -minY, 0);
    if (offset.current && offset.current.position.lengthSq() === 0) offset.current.position.copy(target.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [object.key]);

  // settle the object on the ground (and centre it once) as parts land or change
  const settle = useCallback(() => {
    const o = oriented.current;
    const off = offset.current;
    if (!o || !off || object.parts.length === 0) return;
    off.updateWorldMatrix(true, true);
    const box = new THREE.Box3();
    o.traverse((c) => {
      const mesh = c as THREE.Mesh;
      if (mesh.isMesh && mesh.visible && mesh.geometry && mesh.userData.partId) {
        mesh.geometry.computeBoundingBox();
        const b = mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld);
        box.union(b);
      }
    });
    if (box.isEmpty()) return;
    // into the offset group's own frame: independent of the offset itself
    box.applyMatrix4(off.matrixWorld.clone().invert());
    const next = new THREE.Vector3(target.current.x, -box.min.y, target.current.z);
    if (!centered.current && object.status === "ready") {
      next.x = -(box.min.x + box.max.x) / 2;
      next.z = -(box.min.z + box.max.z) / 2;
      centered.current = true;
    }
    target.current.copy(next);
  }, [object.parts.length, object.status]);

  useEffect(() => {
    const id = window.setTimeout(settle, 140);
    return () => window.clearTimeout(id);
  }, [settle, loadTick, object.values, object.status]);

  // a rebuilt drawing (same card, new server object) gets framed again
  useEffect(() => {
    framed.current = false;
    loaded.current.clear();
    centered.current = false;
  }, [object.id]);

  // once every part of a finished object is on screen, bring it into view
  useEffect(() => {
    if (framed.current || object.status !== "ready" || object.parts.length === 0) return;
    if (!object.parts.every((p) => loaded.current.has(p.id))) return;
    const restored = isRestoring();
    const id = window.setTimeout(() => {
      framed.current = true;
      requestFocus(object.key, !restored);
    }, restored ? 220 : 380);
    return () => window.clearTimeout(id);
  }, [loadTick, object.status, object.parts, object.key]);

  useFrame((_, dt) => {
    const off = offset.current;
    if (!off) return;
    off.position.lerp(target.current, Math.min(dt * 7, 1));
  });

  useEffect(() => {
    const g = outer.current;
    if (g) objectGroups.set(object.key, g);
    return () => {
      objectGroups.delete(object.key);
    };
  }, [object.key]);

  // ---------------------------------------------------------------- pointer: tap selects, drag places
  const drag = useRef<{
    x: number;
    y: number;
    ground: THREE.Vector3;
    pos: [number, number];
    partId: string | null;
    before: Transform3;
    moved: boolean;
    pointerId: number;
  } | null>(null);

  const onPointerDown = (e: ThreeEvent<PointerEvent>) => {
    if (object.status !== "ready" && object.parts.length === 0) return;
    e.stopPropagation();
    const partId = partIdOf(e.object);
    const hit = new THREE.Vector3();
    e.ray.intersectPlane(GROUND, hit);
    drag.current = {
      x: e.clientX,
      y: e.clientY,
      ground: hit,
      pos: [...object.position] as [number, number],
      partId,
      before: transformOf(object),
      moved: false,
      pointerId: e.pointerId,
    };
    (e.target as unknown as Element).setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ThreeEvent<PointerEvent>) => {
    const d = drag.current;
    if (!d) return;
    if (readOnly) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) return;
    if (!d.moved) {
      d.moved = true;
      setDragging(true);
    }
    const hit = new THREE.Vector3();
    if (!e.ray.intersectPlane(GROUND, hit)) return;
    previewTransform(object.key, { position: [d.pos[0] + hit.x - d.ground.x, d.pos[1] + hit.z - d.ground.z] });
  };

  const onPointerUp = (e: ThreeEvent<PointerEvent>) => {
    const d = drag.current;
    if (!d) return;
    e.stopPropagation();
    (e.target as unknown as Element).releasePointerCapture?.(d.pointerId);
    drag.current = null;
    if (d.moved) {
      setDragging(false);
      commitTransform(object.key, d.before);
    } else {
      select(object.key, d.partId ? [d.partId] : []);
    }
  };

  return (
    <group
      ref={outer}
      position={[object.position[0], 0, object.position[1]]}
      rotation={[0, object.rotationY, 0]}
      scale={object.scale}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerOver={(e) => {
        e.stopPropagation();
        const pid = partIdOf(e.object);
        if (pid) setHover({ key: object.key, partId: pid });
        document.body.style.cursor = readOnly ? "pointer" : "grab";
      }}
      onPointerOut={() => {
        setHover(null);
        document.body.style.cursor = "";
      }}
    >
      <ContactShadows position={[0, 0.002, 0]} opacity={0.5} scale={5.5} blur={2.4} far={0.5} resolution={512} color="#3b3226" />
      <group ref={offset}>
        <group ref={oriented} rotation={[object.up === "z" ? -Math.PI / 2 : 0, 0, 0]}>
          {object.parts.map((p) => (
            <PartNode
              key={p.id}
              objKey={object.key}
              part={p}
              transform={transforms.get(p.id)}
              onLoaded={() => {
                loaded.current.add(p.id);
                setLoadTick((t) => t + 1);
              }}
            />
          ))}
          <GhostSketch object={object} show={showSketch || object.status === "generating" || object.status === "failed"} />
        </group>
      </group>
    </group>
  );
}
