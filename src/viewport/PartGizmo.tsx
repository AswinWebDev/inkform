import { TransformControls } from "@react-three/drei";
import { createPortal, useThree } from "@react-three/fiber";
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import type { PartTransform } from "../../shared/transform.ts";
import { commitParams, previewParams, setDragging, useStore } from "../state/store.ts";

const KEYS = ["ux", "uy", "uz", "urx", "ury", "urz", "us"] as const;
const R2D = 180 / Math.PI;

/**
 * Move / rotate / scale handle for one part. The handle sits on the part's
 * attachment point inside the object's drawing frame, so its local position
 * deltas are drawing-frame offsets. They drive the part's hidden controls
 * (`<part>__ux` …), which preview instantly and commit as one undo step.
 */
export function PartGizmo({ objKey, partId, transform, center }: { objKey: string; partId: string; transform: PartTransform; center?: [number, number, number] }) {
  const mode = useStore((s) => s.gizmo);
  // the handle's helper expects to live at the scene root; only its target sits in the object's frame
  const scene = useThree((s) => s.scene);
  const camControls = useThree((s) => s.controls) as { enabled: boolean } | null;
  const dom = useThree((s) => s.gl.domElement);
  const [proxy, setProxy] = useState<THREE.Object3D | null>(null);
  const start = useRef<{ pos: THREE.Vector3; quat: THREE.Quaternion; values: Record<string, number>; last: Record<string, number> } | null>(null);

  // follow the part while nobody is dragging: move arrows sit in the middle of the part (where people
  // look and grab), the turn and size handles on the point it turns and grows about
  const centerKey = center?.map((v) => v.toFixed(4)).join(",");
  useEffect(() => {
    if (!proxy || start.current) return;
    if (mode === "translate" && center) proxy.position.set(center[0], center[1], center[2]);
    else proxy.position.set(transform.pivot[0] + transform.move[0], transform.pivot[1] + transform.move[1], transform.pivot[2] + transform.move[2]);
    proxy.quaternion.identity();
    proxy.scale.set(1, 1, 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proxy, transform, mode, centerKey]);

  // the camera must not move while the pointer is on a handle (it would grab the drag first)
  const [tc, setTc] = useState<{ addEventListener: (t: string, f: (e: { value: unknown }) => void) => void; removeEventListener: (t: string, f: (e: { value: unknown }) => void) => void } | null>(null);
  useEffect(() => {
    if (!tc) return;
    const onAxis = (e: { value: unknown }) => {
      if (start.current) return;
      const onHandle = e.value !== null;
      // immediately (the press may follow the hover within the same frame), then through the store
      if (camControls) camControls.enabled = !onHandle;
      setDragging(onHandle);
    };
    tc.addEventListener("axis-changed", onAxis);
    // capture phase runs before the camera's own listener: a press on a handle never reaches the camera
    const onDown = () => {
      if ((tc as unknown as { axis: string | null }).axis !== null && camControls) camControls.enabled = false;
    };
    const onUp = () => {
      if (camControls && (tc as unknown as { axis: string | null }).axis === null) camControls.enabled = true;
    };
    dom.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    return () => {
      dom.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      tc.removeEventListener("axis-changed", onAxis);
      if (camControls) camControls.enabled = true;
      setDragging(false);
    };
  }, [tc, camControls, dom]);

  const ids = KEYS.map((k) => `${partId}__${k}`);
  const current = () => {
    const o = useStore.getState().objects.find((x) => x.key === objKey);
    return Object.fromEntries(ids.map((id, i) => [id, o?.values[id] ?? (KEYS[i] === "us" ? 1 : 0)]));
  };

  return (
    <>
      <object3D ref={setProxy} />
      {proxy && mode
        ? createPortal(
        <TransformControls
          ref={setTc as never}
          object={proxy}
          mode={mode}
          size={mode === "translate" ? 1.1 : 0.9}
          onMouseDown={() => {
            const values = current();
            start.current = { pos: proxy.position.clone(), quat: proxy.quaternion.clone(), values, last: values };
            setDragging(true);
          }}
          onObjectChange={() => {
            const st = start.current;
            if (!st) return;
            const v = st.values;
            const next: Record<string, number> = {};
            const d = proxy.position.clone().sub(st.pos);
            next[ids[0]!] = v[ids[0]!]! + d.x;
            next[ids[1]!] = v[ids[1]!]! + d.y;
            next[ids[2]!] = v[ids[2]!]! + d.z;
            const dq = st.quat.clone().invert().multiply(proxy.quaternion);
            const e = new THREE.Euler().setFromQuaternion(dq, "XYZ");
            next[ids[3]!] = v[ids[3]!]! + e.x * R2D;
            next[ids[4]!] = v[ids[4]!]! + e.y * R2D;
            next[ids[5]!] = v[ids[5]!]! + e.z * R2D;
            const sc = [proxy.scale.x, proxy.scale.y, proxy.scale.z].reduce((a, b) => (Math.abs(b - 1) > Math.abs(a - 1) ? b : a), 1);
            next[ids[6]!] = v[ids[6]!]! * sc;
            st.last = next;
            previewParams(objKey, next);
          }}
          onMouseUp={() => {
            const st = start.current;
            start.current = null;
            if (st) commitParams(objKey, st.values, st.last);
            proxy.quaternion.identity();
            proxy.scale.set(1, 1, 1);
          }}
        />,
            scene,
          )
        : null}
    </>
  );
}
