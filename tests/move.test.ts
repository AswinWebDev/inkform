/**
 * Moving things in the 3D view (src/viewport/drag.ts, used by ObjectNode and the zoom buttons).
 * Real three.js scenes with a perspective camera: after a drag, the point you grabbed must sit
 * exactly under the pointer, for rotated, scaled and top-view objects and for mirrored twins.
 * No browser, no WebGL. Run: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import {
  boxCenter,
  carriedBy,
  localDelta,
  nudgeDelta,
  NUDGE,
  objectDragPosition,
  partFrame,
  partMoveValues,
  slidePlane,
  zoomStep,
} from "../src/viewport/drag.ts";

function camera(): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(40, 16 / 10, 0.1, 100);
  cam.position.set(3, 2.5, 5);
  cam.lookAt(1, 0.5, -0.5);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}
const project = (cam: THREE.Camera, p: THREE.Vector3) => {
  const v = p.clone().project(cam);
  return new THREE.Vector2(v.x, v.y);
};
/** Where the pointer's ray at `ndc` meets `plane`. */
function hitAt(cam: THREE.Camera, ndc: THREE.Vector2, plane: THREE.Plane): THREE.Vector3 {
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, cam);
  const hit = new THREE.Vector3();
  assert.ok(ray.ray.intersectPlane(plane, hit), "the pointer's ray meets the plane");
  return hit;
}
const near = (a: THREE.Vector2, b: THREE.Vector2, eps = 1e-6) => a.distanceTo(b) < eps;

/**
 * An object the way ObjectNode builds it: outer group (position on the floor, turn, size) ->
 * drawing frame ("oriented": tipped flat for a top view) -> part node `<id>__T` (its move) -> mesh;
 * with `mirror`, also the twin `<id>__T2` under a parent that flips X.
 */
function objectScene(opts: { turn?: number; size?: number; topView?: boolean; mirror?: boolean } = {}) {
  const outer = new THREE.Group();
  outer.position.set(1, 0, -0.5);
  outer.rotation.y = opts.turn ?? 0;
  outer.scale.setScalar(opts.size ?? 1);
  const oriented = new THREE.Group();
  if (opts.topView) oriented.rotation.x = -Math.PI / 2;
  outer.add(oriented);
  const root = new THREE.Group();
  oriented.add(root);
  const node = new THREE.Group();
  node.name = "wing__T";
  node.position.set(0.3, 0.6, 0.1);
  const mesh = new THREE.Mesh();
  node.add(mesh);
  root.add(node);
  let twinMesh: THREE.Mesh | undefined;
  let twin: THREE.Group | undefined;
  if (opts.mirror) {
    const flip = new THREE.Group();
    flip.scale.set(-1, 1, 1);
    root.add(flip);
    twin = new THREE.Group();
    twin.name = "wing__T2";
    twin.position.copy(node.position);
    twinMesh = new THREE.Mesh();
    twin.add(twinMesh);
    flip.add(twin);
  }
  outer.updateMatrixWorld(true);
  return { outer, oriented, node, mesh, twin, twinMesh };
}

test("a dragged object keeps the grabbed point under the pointer (and the old floor drag did not)", () => {
  const cam = camera();
  const { outer, mesh } = objectScene({ turn: 0.6, size: 1.4 });
  // grab the object on its side, well above the floor
  const local = new THREE.Vector3(0.1, 0.5, 0.2);
  const grab = mesh.localToWorld(local.clone());
  const start: [number, number] = [outer.position.x, outer.position.z];
  const ndc0 = project(cam, grab);
  const ndc1 = ndc0.clone().add(new THREE.Vector2(-0.18, -0.12));

  const hit = hitAt(cam, ndc1, slidePlane("object", grab, cam.getWorldDirection(new THREE.Vector3())));
  const [x, z] = objectDragPosition(start, grab, hit);
  outer.position.set(x, 0, z);
  outer.updateMatrixWorld(true);
  assert.ok(near(project(cam, mesh.localToWorld(local.clone())), ndc1), "the grabbed point is under the pointer");
  assert.equal(outer.position.y, 0, "it stays on the floor");

  // before the fix the drag was measured on the floor itself: the object slid away from the pointer
  const floor = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const g0 = hitAt(cam, ndc0, floor);
  const g1 = hitAt(cam, ndc1, floor);
  outer.position.set(start[0] + g1.x - g0.x, 0, start[1] + g1.z - g0.z);
  outer.updateMatrixWorld(true);
  assert.ok(project(cam, mesh.localToWorld(local.clone())).distanceTo(ndc1) > 0.03, "the floor drag misses");
});

for (const opts of [{}, { turn: 1.1, size: 0.6 }, { topView: true, turn: -0.4, size: 1.7 }] as const) {
  test(`a dragged part follows the pointer at the same depth (${JSON.stringify(opts)})`, () => {
    const cam = camera();
    const { oriented, node, mesh } = objectScene(opts);
    const local = new THREE.Vector3(0.04, -0.02, 0.03);
    const grab = mesh.localToWorld(local.clone());
    const facing = cam.getWorldDirection(new THREE.Vector3());
    const depth0 = grab.clone().sub(cam.position).dot(facing);
    const ndc1 = project(cam, grab).add(new THREE.Vector2(0.15, 0.1));

    const hit = hitAt(cam, ndc1, slidePlane("part", grab, facing));
    const frame = partFrame(mesh, oriented);
    assert.equal(frame, node.parent, "the frame is the part node's parent");
    const before = { wing__ux: 0.2, wing__uy: -0.1, wing__uz: 0 };
    const next = partMoveValues("wing", before, localDelta(frame.matrixWorld, grab, hit));
    // the part's move controls add to its position in the drawing frame
    node.position.x += next.wing__ux! - before.wing__ux;
    node.position.y += next.wing__uy! - before.wing__uy;
    node.position.z += next.wing__uz! - before.wing__uz;
    node.updateMatrixWorld(true);
    const moved = mesh.localToWorld(local.clone());
    assert.ok(near(project(cam, moved), ndc1), "the grabbed point is under the pointer");
    assert.ok(Math.abs(moved.clone().sub(cam.position).dot(facing) - depth0) < 1e-6, "same distance from the camera");
  });
}

test("dragging the mirrored twin of a pair moves the pair so the twin follows the pointer", () => {
  const cam = camera();
  const { oriented, node, twin, twinMesh, mesh } = objectScene({ mirror: true, turn: 0.3 });
  const grab = twinMesh!.localToWorld(new THREE.Vector3());
  const ndc1 = project(cam, grab).add(new THREE.Vector2(0.2, 0));
  const hit = hitAt(cam, ndc1, slidePlane("part", grab, cam.getWorldDirection(new THREE.Vector3())));

  const frame = partFrame(twinMesh!, oriented);
  assert.equal(frame, twin!.parent, "the twin's own (flipped) frame");
  const delta = localDelta(frame.matrixWorld, grab, hit);
  // both copies share one transform: move them together
  for (const n of [node, twin!]) n.position.add(delta);
  oriented.updateMatrixWorld(true);
  assert.ok(near(project(cam, twinMesh!.localToWorld(new THREE.Vector3())), ndc1), "the twin is under the pointer");
  // dragged to the right on screen: the shared move goes the other way, so the original moves left
  assert.ok(delta.x < 0, "the shared move flips for the twin");
  assert.ok(project(cam, mesh.localToWorld(new THREE.Vector3())).x < project(cam, grab).x);

  // measured in the drawing's frame instead (the bug this guards against), the twin runs the other way
  const wrong = localDelta(oriented.matrixWorld, grab, hit);
  assert.ok(Math.sign(wrong.x) !== Math.sign(delta.x));
});

test("parts carried along: the selected part and everything hanging off it", () => {
  const parts = [{ id: "body" }, { id: "arm", on: "body" }, { id: "hand", on: "arm" }, { id: "hat", on: "head" }, { id: "head", on: "body" }];
  assert.ok(carriedBy(parts, "arm", "arm"));
  assert.ok(carriedBy(parts, "arm", "hand"));
  assert.ok(carriedBy(parts, "body", "hat"));
  assert.ok(!carriedBy(parts, "arm", "body"));
  assert.ok(!carriedBy(parts, "arm", "hat"));
  // a loop in "on" never hangs
  assert.ok(!carriedBy([{ id: "a", on: "b" }, { id: "b", on: "a" }], "c", "a"));
});

test("move controls, arrow-key nudges and where the arrows sit", () => {
  assert.deepEqual(partMoveValues("leg", { leg__ux: 0.5 }, new THREE.Vector3(0.1, -0.2, 0.3)), { leg__ux: 0.6, leg__uy: -0.2, leg__uz: 0.3 });
  assert.deepEqual(nudgeDelta("ArrowRight", false, false), [NUDGE.step, 0, 0]);
  assert.deepEqual(nudgeDelta("ArrowLeft", true, false), [-NUDGE.big, 0, 0]);
  assert.deepEqual(nudgeDelta("ArrowUp", false, false), [0, NUDGE.step, 0]);
  assert.deepEqual(nudgeDelta("ArrowDown", false, true), [0, 0, NUDGE.step]);
  assert.deepEqual(nudgeDelta("ArrowUp", true, true), [0, 0, -NUDGE.big]);
  assert.equal(nudgeDelta("a", false, false), null);
  assert.deepEqual(boxCenter({ lo: [0, 0, -1], hi: [2, 1, 1] }, null), [1, 0.5, 0]);
  assert.equal(boxCenter({ lo: [0, 0, 0], hi: [1, 1, 1] }, "x"), undefined, "a mirrored pair keeps its attachment point");
  assert.equal(boxCenter(undefined, null), undefined);
});

test("zoom steps: in then out lands where it started, and presses stack", () => {
  for (const d of [0.9, 3, 12.5]) {
    const inOnce = d - zoomStep(d, 1);
    assert.ok(inOnce < d);
    assert.ok(Math.abs(inOnce - zoomStep(inOnce, -1) - d) < 1e-12);
  }
  let d = 8;
  for (let i = 0; i < 3; i++) d -= zoomStep(d, 1);
  assert.ok(Math.abs(d - 8 * 0.75 ** 3) < 1e-12);
});
