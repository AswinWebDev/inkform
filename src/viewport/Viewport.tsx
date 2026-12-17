import { CameraControls, Environment, Grid, Lightformer } from "@react-three/drei";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { EffectComposer, N8AO, Outline } from "@react-three/postprocessing";
import { BlendFunction, KernelSize } from "postprocessing";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { clearSelection, useStore } from "../state/store.ts";
import { ObjectNode } from "./ObjectNode.tsx";
import { objectGroups, partMeshes, setNavigator, useRegistryVersion } from "./registry.ts";
import { zoomStep } from "./drag.ts";

export const PAPER = "#f3eee4";

function Lights() {
  return (
    <>
      <hemisphereLight args={["#fffaf0", "#d8cdb8", 0.55]} />
      <ShadowSun />
      <Environment resolution={256} frames={1}>
        <color attach="background" args={["#f6f1e8"]} />
        <Lightformer form="rect" intensity={2.2} color="#ffffff" position={[0, 5, -6]} scale={[10, 5, 1]} />
        <Lightformer form="rect" intensity={1.2} color="#fff1dc" position={[-6, 2, 2]} rotation-y={Math.PI / 2} scale={[8, 4, 1]} />
        <Lightformer form="rect" intensity={1.0} color="#dbe8ff" position={[6, 2, 2]} rotation-y={-Math.PI / 2} scale={[8, 4, 1]} />
        <Lightformer form="circle" intensity={2.5} color="#ffffff" position={[0, 8, 0]} rotation-x={Math.PI / 2} scale={4} />
      </Environment>
    </>
  );
}

const SUN_DIR = new THREE.Vector3(4, 7, 5).normalize();

/**
 * One shadow-casting sun for the whole scene. Its shadow camera is refitted to
 * the objects every few frames, so a shadow always sits under its object, also
 * while the object is being dragged.
 */
function ShadowSun() {
  const light = useRef<THREE.DirectionalLight>(null);
  const tick = useRef(0);
  const box = useMemo(() => new THREE.Box3(), []);
  const part = useMemo(() => new THREE.Box3(), []);
  useEffect(() => {
    const l = light.current;
    if (!l) return;
    l.shadow.mapSize.set(2048, 2048);
    l.shadow.bias = -0.0004;
    l.shadow.normalBias = 0.025;
    l.shadow.radius = 4;
    l.target.position.set(0, 0, 0);
    l.parent?.add(l.target);
  }, []);
  useFrame(() => {
    const l = light.current;
    if (!l || tick.current++ % 4 !== 0) return;
    box.makeEmpty();
    for (const g of objectGroups.values()) {
      g.updateWorldMatrix(true, true);
      g.traverse((c) => {
        const m = c as THREE.Mesh;
        if (m.isMesh && m.visible && m.geometry && m.userData.partId) {
          if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
          part.copy(m.geometry.boundingBox!).applyMatrix4(m.matrixWorld);
          box.union(part);
        }
      });
    }
    if (box.isEmpty()) box.setFromCenterAndSize(new THREE.Vector3(0, 0.5, 0), new THREE.Vector3(4, 1, 4));
    box.min.y = Math.min(box.min.y, 0);
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1.5) * 1.15;
    l.target.position.copy(center);
    l.target.updateMatrixWorld();
    l.position.copy(center).addScaledVector(SUN_DIR, radius * 2.5);
    const cam = l.shadow.camera;
    if (cam.right !== radius || cam.far < radius * 5) {
      cam.left = -radius;
      cam.right = radius;
      cam.top = radius;
      cam.bottom = -radius;
      cam.near = 0.1;
      cam.far = radius * 5;
      cam.updateProjectionMatrix();
    }
  });
  return <directionalLight ref={light} position={[4, 7, 5]} intensity={1.5} castShadow />;
}

/** Catches the sun's shadows on the paper floor; invisible everywhere else. */
function ShadowCatcher() {
  return (
    <mesh rotation-x={-Math.PI / 2} position={[0, 0, 0]} receiveShadow renderOrder={-1}>
      <planeGeometry args={[400, 400]} />
      <shadowMaterial transparent opacity={0.2} color="#3b3226" depthWrite={false} />
    </mesh>
  );
}

/** The grid lives on layer 1: visible to the main camera, invisible to contact-shadow passes. */
const GRID_LAYER = 1;

function Ground() {
  const camera = useThree((s) => s.camera);
  useEffect(() => {
    camera.layers.enable(GRID_LAYER);
  }, [camera]);
  return (
    <>
      <Grid
        ref={(g) => g?.layers.set(GRID_LAYER)}
        position={[0, -0.001, 0]}
        infiniteGrid
        cellSize={0.25}
        sectionSize={1}
        cellThickness={0.6}
        sectionThickness={1}
        cellColor="#e4dccb"
        sectionColor="#d6c9b0"
        fadeDistance={26}
        fadeStrength={1.6}
      />
    </>
  );
}

/** Frames objects when they are created, finished or explicitly focused. */
function CameraRig() {
  const ref = useRef<CameraControls>(null);
  const dragging = useStore((s) => s.dragging);
  const focus = useStore((s) => s.focusRequest);
  const frame = (key: string, smooth = true) => {
    const controls = ref.current;
    // "*" frames every object in the scene
    const all = key === "*";
    const list = useStore.getState().objects.filter((x) => (all ? x.status !== "failed" : x.key === key));
    const o = list[0];
    if (!controls || !o) return;
    const box = new THREE.Box3();
    for (const obj of list) {
      const g = objectGroups.get(obj.key);
      if (!g || !obj.parts.length) continue;
      g.updateWorldMatrix(true, true);
      g.traverse((c) => {
        const m = c as THREE.Mesh;
        // only real part geometry: not shadows, not the sketch overlay
        if (m.isMesh && m.geometry && m.userData.partId) {
          m.geometry.computeBoundingBox();
          box.union(m.geometry.boundingBox!.clone().applyMatrix4(m.matrixWorld));
        }
      });
    }
    if (box.isEmpty()) {
      const c = new THREE.Vector3(o.position[0], 0.9, o.position[1]);
      box.setFromCenterAndSize(c, new THREE.Vector3(2.2, 1.8, 2.2));
    }
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 0.6);
    // look from the drawing's own viewpoint, turned a little so depth reads
    const az = o.up === "z" ? 0.35 : 0.5;
    const polar = o.up === "z" ? 0.75 : 1.2;
    // fit the bounding sphere in the narrower field of view, with room for the side panels
    const cam = controls.camera as THREE.PerspectiveCamera;
    const vFov = (cam.fov * Math.PI) / 180;
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * cam.aspect);
    const fov = Math.min(vFov, hFov * (window.innerWidth > 820 ? 0.62 : 0.9));
    const dist = (radius / Math.sin(fov / 2)) * 1.05;
    const pos = new THREE.Vector3().setFromSphericalCoords(dist, polar, az).add(center);
    void controls.setLookAt(pos.x, pos.y, pos.z, center.x, center.y, center.z, smooth);
  };

  useEffect(() => {
    if (focus) frame(focus.key, focus.smooth);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.n]);

  // zoom buttons: a step toward (or away from) what the camera looks at, within the usual limits
  const zoom = useStore((s) => s.zoomRequest);
  useEffect(() => {
    const controls = ref.current;
    if (!zoom || !controls) return;
    // relative steps stack when the button is pressed again mid-move (the limits above still apply)
    void controls.dolly(zoomStep(controls.distance, zoom.dir), true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom?.n]);

  // two hands: pinching apart (or together) zooms by how far they moved (the distance shrinks by that
  // factor); turning them, or moving both, turns and tilts the view about what it looks at
  useEffect(() => {
    setNavigator(({ zoom, azimuth, polar }) => {
      const controls = ref.current;
      if (!controls || useStore.getState().dragging) return;
      if (zoom !== 1) void controls.dolly(controls.distance * (1 - 1 / zoom), false);
      if (azimuth || polar) void controls.rotate(azimuth, polar, false);
    });
    return () => setNavigator(null);
  }, []);

  return (
    <CameraControls
      ref={ref}
      makeDefault
      enabled={!dragging}
      minDistance={0.8}
      maxDistance={40}
      maxPolarAngle={Math.PI / 2 - 0.04}
      smoothTime={0.35}
      dollyToCursor
    />
  );
}

function Outlines() {
  // the clean view shows the scene, not the selection
  const selection = useStore((s) => (s.uiHidden ? null : s.selection));
  const hover = useStore((s) => (s.uiHidden ? null : s.hover));
  const version = useRegistryVersion();
  const selected = useMemo(
    () => (selection ? partMeshes(selection.key, selection.partIds.length ? selection.partIds : "all") : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selection, version],
  );
  const hovered = useMemo(
    () => (hover && !(selection?.key === hover.key && (selection.partIds.length === 0 || selection.partIds.includes(hover.partId))) ? partMeshes(hover.key, [hover.partId]) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hover, selection, version],
  );
  // Toon objects get ink outlines; Real / Clay / Low-poly get soft ambient occlusion
  const toonKeys = useStore((s) => s.objects.filter((o) => o.style === "toon").map((o) => o.key).join(","));
  const depthLook = useStore((s) => s.objects.some((o) => o.style === "real" || o.style === "clay" || o.style === "lowpoly"));
  const toon = useMemo(
    () => (toonKeys ? toonKeys.split(",").flatMap((k) => partMeshes(k, "all")) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [toonKeys, version],
  );
  return (
    <EffectComposer multisampling={4} autoClear={false}>
      {depthLook ? <N8AO aoRadius={0.6} distanceFalloff={0.8} intensity={2.2} color="#2a2118" halfRes /> : <></>}
      {/* each outline needs its own selection layer, or clearing one clears the others */}
      <Outline
        selectionLayer={12}
        selection={toon}
        visibleEdgeColor={0x1d1b19}
        hiddenEdgeColor={0x1d1b19}
        xRay={false}
        edgeStrength={16}
        width={1400}
        blur
        kernelSize={KernelSize.SMALL}
        blendFunction={BlendFunction.ALPHA}
      />
      <Outline
        selectionLayer={10}
        selection={hovered}
        visibleEdgeColor={0x1d1b19}
        hiddenEdgeColor={0x1d1b19}
        edgeStrength={2.2}
        width={1200}
        blur
        kernelSize={KernelSize.VERY_SMALL}
        blendFunction={BlendFunction.ALPHA}
      />
      <Outline
        selectionLayer={11}
        selection={selected}
        visibleEdgeColor={0xff5b2e}
        hiddenEdgeColor={0xffb39c}
        edgeStrength={14}
        width={1600}
        blur
        kernelSize={KernelSize.VERY_SMALL}
        blendFunction={BlendFunction.ALPHA}
        pulseSpeed={0}
      />
    </EffectComposer>
  );
}

function RendererSettings() {
  const gl = useThree((s) => s.gl);
  useEffect(() => {
    gl.toneMapping = THREE.ACESFilmicToneMapping;
    gl.toneMappingExposure = 1.05;
  }, [gl]);
  return null;
}

export function Viewport({ showSketch }: { showSketch: boolean }) {
  const objects = useStore((s) => s.objects);
  return (
    <Canvas
      shadows="soft"
      dpr={[1, 2]}
      camera={{ position: [3.2, 2.4, 5.2], fov: 35, near: 0.05, far: 200 }}
      onPointerMissed={(e) => {
        if (e.type === "click") clearSelection();
      }}
      gl={{ antialias: true, preserveDrawingBuffer: true }}
    >
      <color attach="background" args={[PAPER]} />
      <fog attach="fog" args={[PAPER, 22, 48]} />
      <RendererSettings />
      <Lights />
      <Ground />
      <ShadowCatcher />
      {objects.map((o) => (
        <ObjectNode key={o.key} object={o} showSketch={showSketch} />
      ))}
      <CameraRig />
      <Outlines />
    </Canvas>
  );
}
