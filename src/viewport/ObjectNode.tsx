import { Line } from "@react-three/drei";
import { useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { normalizeStrokes } from "../../shared/geometry.ts";
import { effectiveObjectMotion, effectivePartMotion, objectMotionAt } from "../../shared/look.ts";
import { spinRotors, type V3 } from "../../shared/rotor.ts";
import { computeTransforms } from "../../shared/transform.ts";
import {
  commitParams,
  commitTransform,
  previewParams,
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
import { boxCenter, carriedBy, localDelta, objectDragPosition, partFrame, partMoveValues, slidePlane } from "./drag.ts";
import { PartGizmo } from "./PartGizmo.tsx";
import { PartNode } from "./PartNode.tsx";
import { isRestoring, objectGroups } from "./registry.ts";

function partIdOf(o: THREE.Object3D | null): string | null {
  let cur: THREE.Object3D | null = o;
  while (cur) {
    if (cur.userData?.partId) return cur.userData.partId as string;
    if (cur.userData?.sk_part) return cur.userData.sk_part as string;
    cur = cur.parent;
  }
  return null;
}

function onGizmo(o: THREE.Object3D | null): boolean {
  for (let cur = o; cur; cur = cur.parent) if (cur.type.startsWith("TransformControls") || (cur as { isTransformControlsRoot?: boolean }).isTransformControlsRoot) return true;
  return false;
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
  /** whole-object motion sits between placement and parts, so settling ignores it */
  const motion = useRef<THREE.Group>(null);
  const readOnly = useStore((s) => s.readOnly);
  const dragging = useStore((s) => s.dragging);
  const camControls = useThree((s) => s.controls) as { enabled: boolean } | null;
  // the part with a move / rotate / scale handle, if it belongs to this object
  const gizmoPart = useStore((s) => (s.gizmo && s.selection?.key === object.key && s.selection.partIds.length === 1 && !s.readOnly ? s.selection.partIds[0]! : null));
  // a fill (coffee in a mug) rides with its container: it has no handle of its own
  const handlePart = gizmoPart && !object.parts.find((p) => p.id === gizmoPart)?.xf?.follow ? gizmoPart : null;
  const target = useRef(new THREE.Vector3());
  const centered = useRef(false);
  const [loadTick, setLoadTick] = useState(0);
  const loaded = useRef(new Set<string>());
  const framed = useRef(false);

  const transforms = useMemo(
    () => computeTransforms(object.parts.map((p) => ({ id: p.id, ...p.xf })), object.values),
    [object.parts, object.values],
  );

  // parts that spin together (a fan's hub and blades) turn about the hub, not each on its own
  const boxes = useRef(new Map<string, { lo: V3; hi: V3 }>());
  const [boxTick, setBoxTick] = useState(0);
  const reportBox = useCallback((id: string, lo: V3, hi: V3) => {
    const prev = boxes.current.get(id);
    if (prev && prev.lo.every((v, k) => Math.abs(v - lo[k]!) < 1e-4) && prev.hi.every((v, k) => Math.abs(v - hi[k]!) < 1e-4)) return;
    boxes.current.set(id, { lo, hi });
    setBoxTick((t) => t + 1);
  }, []);
  const rotors = useMemo(
    () =>
      spinRotors(
        object.parts
          .filter((p) => boxes.current.has(p.id) && p.visible !== false)
          .map((p) => ({
            id: p.id,
            on: p.on,
            ...boxes.current.get(p.id)!,
            motion: effectivePartMotion(object.look?.parts[p.id], object.motion, p.id),
            fixedAxis: !!object.motion?.parts?.[p.id]?.axis,
          })),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [boxTick, object.parts, object.look, object.motion],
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
    // not while something is being dragged: the frame the drag works in would slide under the pointer
    if (useStore.getState().dragging) return;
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
    // into the resting frame (offset, without any motion): independent of the offset itself
    const rest = motion.current ?? off;
    rest.updateWorldMatrix(true, false);
    box.applyMatrix4(rest.matrixWorld.clone().invert());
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
  }, [settle, loadTick, object.values, object.status, dragging]);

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

  // whole-object motion (a plane in flight, a boat bobbing, a bunny hopping), eased in and out
  const motionSize = useRef(1);
  const blend = useRef(0);
  const kind = object.animate ? effectiveObjectMotion(object.look, object.motion) : "none";
  const speed = object.motion?.speed ?? 1;
  useEffect(() => {
    const o = oriented.current;
    if (!o) return;
    const box = new THREE.Box3();
    o.traverse((c) => {
      const m = c as THREE.Mesh;
      if (m.isMesh && m.geometry && m.userData.partId) box.expandByObject(m);
    });
    if (!box.isEmpty()) motionSize.current = Math.max(box.getSize(new THREE.Vector3()).y, 0.3);
  }, [loadTick, kind]);
  const turnStart = useRef(0);
  useFrame(({ clock }, dt) => {
    const g = motion.current;
    if (!g) return;
    // a turntable starts from where the object faces now, and stops where it is
    if (kind === "turntable" && turnStart.current === 0) turnStart.current = clock.elapsedTime || 1e-3;
    if (kind !== "turntable" && turnStart.current !== 0) {
      turnStart.current = 0;
      g.rotation.y = 0;
    }
    blend.current += ((kind === "none" ? 0 : 1) - blend.current) * Math.min(dt * 2.5, 1);
    if (blend.current < 0.001 && kind === "none") {
      if (g.position.y !== 0 || g.rotation.x !== 0) {
        g.position.set(0, 0, 0);
        g.rotation.set(0, 0, 0);
        g.scale.set(1, 1, 1);
      }
      return;
    }
    const m = objectMotionAt(kind, kind === "turntable" ? clock.elapsedTime - turnStart.current : clock.elapsedTime, motionSize.current, speed);
    const b = blend.current;
    g.position.y = m.y * b;
    g.rotation.set(m.roll * b, kind === "turntable" ? m.yaw : m.yaw * b, m.pitch * b);
    const sq = 1 + (m.squash - 1) * b;
    g.scale.set(1 + (1 - sq) * 0.5, sq, 1 + (1 - sq) * 0.5);
  });

  useEffect(() => {
    const g = outer.current;
    if (g) objectGroups.set(object.key, g);
    return () => {
      objectGroups.delete(object.key);
    };
  }, [object.key]);

  /** The middle of a part (where its move arrows sit); mirrored parts keep their attachment point. */
  const gizmoCenter = (id: string): V3 | undefined => boxCenter(boxes.current.get(id), object.parts.find((x) => x.id === id)?.mirror);

  // ---------------------------------------------------------------- pointer: tap selects, drag places
  // A drag moves the whole object along the floor; with Move on, dragging the selected part (or anything
  // attached to it) moves that part instead. Either way the point you grabbed stays under the pointer.
  const drag = useRef<{
    x: number;
    y: number;
    /** the grabbed point, world space */
    grab: THREE.Vector3;
    /** the surface the grabbed point slides on */
    plane: THREE.Plane;
    pos: [number, number];
    partId: string | null;
    before: Transform3;
    moved: boolean;
    pointerId: number;
    /** moving one part: its id, the frame of the piece that was hit, its move controls at the start and now */
    movePart?: string;
    frame?: THREE.Object3D;
    partBefore?: Record<string, number>;
    partLast?: Record<string, number>;
  } | null>(null);

  /** The part that Move is on for this object, when `hit` is that part or attached to it. */
  const movingPart = (hit: string | null) => {
    const s = useStore.getState();
    const sel = s.selection;
    if (readOnly || s.gizmo !== "translate" || !hit || sel?.key !== object.key || sel.partIds.length !== 1) return null;
    const id = sel.partIds[0]!;
    return carriedBy(object.parts, id, hit) && object.params.some((p) => p.id === `${id}__ux`) ? id : null;
  };

  const onPointerDown = (e: ThreeEvent<PointerEvent>) => {
    if (object.status !== "ready" && object.parts.length === 0) return;
    // the move / rotate / scale handle handles its own pointer
    if (onGizmo(e.object)) return;
    e.stopPropagation();
    const partId = partIdOf(e.object);
    // a press on an object is a drag or a tap, never the start of an orbit: stop the camera at once (it
    // would turn with the first few pixels of the drag). Touch keeps it, so two fingers can still pinch.
    if (!readOnly && camControls && e.pointerType !== "touch") camControls.enabled = false;
    const movePart = movingPart(partId);
    // a part slides in the plane facing the camera, the object along the floor at the height you grabbed it
    const plane = slidePlane(movePart ? "part" : "object", e.point, e.camera.getWorldDirection(new THREE.Vector3()));
    const values = useStore.getState().objects.find((o) => o.key === object.key)?.values ?? object.values;
    drag.current = {
      x: e.clientX,
      y: e.clientY,
      grab: e.point.clone(),
      plane,
      pos: [...object.position] as [number, number],
      partId,
      before: transformOf(object),
      moved: false,
      pointerId: e.pointerId,
      ...(movePart && oriented.current
        ? {
            movePart,
            frame: partFrame(e.object, oriented.current),
            partBefore: Object.fromEntries(["ux", "uy", "uz"].map((k) => [`${movePart}__${k}`, values[`${movePart}__${k}`] ?? 0])),
          }
        : {}),
    };
    (e.target as unknown as Element).setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ThreeEvent<PointerEvent>) => {
    const d = drag.current;
    if (!d) return;
    if (readOnly) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < (d.movePart ? 3 : 6)) return;
    if (!d.moved) {
      d.moved = true;
      setDragging(true);
    }
    const hit = new THREE.Vector3();
    if (!e.ray.intersectPlane(d.plane, hit)) return;
    if (d.movePart && d.partBefore && d.frame) {
      // the pointer's travel in the drawing's own frame (where the part's move controls live), seen
      // through the piece that was hit: a mirrored twin's frame is flipped, so the twin follows the pointer
      d.frame.updateWorldMatrix(true, false);
      const next = partMoveValues(d.movePart, d.partBefore, localDelta(d.frame.matrixWorld, d.grab, hit));
      d.partLast = next;
      previewParams(object.key, next);
      return;
    }
    previewTransform(object.key, { position: objectDragPosition(d.pos, d.grab, hit) });
  };

  const onPointerUp = (e: ThreeEvent<PointerEvent>) => {
    const d = drag.current;
    if (!d) return;
    e.stopPropagation();
    (e.target as unknown as Element).releasePointerCapture?.(d.pointerId);
    drag.current = null;
    if (camControls && !useStore.getState().dragging) camControls.enabled = true;
    if (d.moved) {
      setDragging(false);
      if (d.movePart && d.partBefore) commitParams(object.key, d.partBefore, d.partLast ?? d.partBefore);
      else commitTransform(object.key, d.before);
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
      onPointerCancel={onPointerUp}
      onPointerOver={(e) => {
        if (onGizmo(e.object)) return;
        e.stopPropagation();
        const pid = partIdOf(e.object);
        if (pid) setHover({ key: object.key, partId: pid });
        document.body.style.cursor = readOnly ? "pointer" : movingPart(pid) ? "move" : "grab";
      }}
      onPointerOut={() => {
        setHover(null);
        document.body.style.cursor = "";
      }}
    >
      <group ref={offset}>
        <group ref={motion}>
        <group ref={oriented} rotation={[object.up === "z" ? -Math.PI / 2 : 0, 0, 0]}>
          {object.parts.map((p) => (
            <PartNode
              key={p.id}
              objKey={object.key}
              part={p}
              transform={transforms.get(p.id)}
              style={object.style}
              look={object.look?.parts[p.id]}
              motion={effectivePartMotion(object.look?.parts[p.id], object.motion, p.id)}
              animate={object.animate}
              rotor={rotors.get(p.id)}
              onBox={(lo, hi) => reportBox(p.id, lo, hi)}
              onLoaded={() => {
                loaded.current.add(p.id);
                setLoadTick((t) => t + 1);
              }}
            />
          ))}
          <GhostSketch object={object} show={showSketch || object.status === "generating" || object.status === "failed"} />
          {handlePart && transforms.get(handlePart) ? (
            <PartGizmo objKey={object.key} partId={handlePart} transform={transforms.get(handlePart)!} center={gizmoCenter(handlePart)} />
          ) : null}
        </group>
        </group>
      </group>
    </group>
  );
}
