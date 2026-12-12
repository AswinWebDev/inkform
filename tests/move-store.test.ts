/**
 * Move as the app runs it (src/state/store.ts): switching parts with Move on sets up the new part's
 * move controls (before, its arrows showed but a drag moved the whole object), arrow-key nudges are
 * one undo step each and reach the server, and the zoom buttons ask the camera for steps.
 * The browser store runs in node with a stubbed network. Run: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ParamInfo } from "../src/api.ts";
import type { SceneObject } from "../src/state/store.ts";

// the store schedules saves with window timers; requests go to a stub that answers like the server
(globalThis as { window?: unknown }).window ??= globalThis;
const calls: { url: string; body: Record<string, unknown> }[] = [];
const param = (id: string): ParamInfo =>
  ({ id, label: id, kind: "length", value: 0, min: -4, max: 4, step: 0.01, unit: "", affects: [], description: "", transformOnly: true }) as unknown as ParamInfo;
const moveParams = (part: string) => ["ux", "uy", "uz"].map((k) => param(`${part}__${k}`));

function object(): SceneObject {
  return {
    key: "k1",
    id: "OBJ123",
    status: "ready",
    stage: "ready",
    stageMessage: "",
    startedAt: 0,
    title: "Plane",
    subject: "a plane",
    view: "side",
    up: "y",
    features: [],
    ambiguity: null,
    parts: [{ id: "body", name: "Body" }, { id: "canopy", name: "Canopy", on: "body" }] as SceneObject["parts"],
    params: moveParams("body"),
    values: { body__ux: 0, body__uy: 0, body__uz: 0 },
    strokes: [],
    rawStrokes: [],
    padSize: [800, 560],
    position: [0, 0],
    rotationY: 0,
    scale: 1,
    structure: 0,
  };
}

globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  calls.push({ url, body });
  let reply: unknown = {};
  if (url.endsWith("/params")) reply = { parts: [], values: body.values, seq: body.seq };
  else if (url.includes("/parts/")) {
    // the server adds the part's hidden move controls and answers with the whole object
    const o = object();
    const part = decodeURIComponent(url.split("/parts/")[1]!);
    reply = {
      manifest: {
        id: o.id, rev: 1, title: o.title, subject: o.subject, view: o.view, up: o.up, features: [], ambiguity: null,
        parts: o.parts, params: [...o.params, ...moveParams(part)], values: { ...o.values, [`${part}__ux`]: 0, [`${part}__uy`]: 0, [`${part}__uz`]: 0 },
        sketch: { strokes: [] },
      },
      snap: "s1",
      select: null,
    };
  }
  return { ok: true, status: 200, json: async () => reply, text: async () => JSON.stringify(reply) } as Response;
}) as typeof fetch;

const settle = () => new Promise((r) => setTimeout(r, 20));

test("picking another part with Move on gives that part its own move controls", async () => {
  const store = await import("../src/state/store.ts");
  store.useStore.setState({ objects: [object()], selection: { key: "k1", partIds: ["body"] }, gizmo: "translate", readOnly: false });
  calls.length = 0;
  store.select("k1", ["canopy"]);
  await settle();
  const edit = calls.find((c) => c.url === "/api/objects/OBJ123/parts/canopy");
  assert.ok(edit, "asked the server for the canopy's move controls");
  assert.equal(edit.body.op, "gizmo");
  const o = store.getObject("k1")!;
  assert.ok(o.params.some((p) => p.id === "canopy__ux"), "the canopy has its move controls");
  assert.equal(store.useStore.getState().gizmo, "translate", "Move stays on");
  // picking it again (controls already there) asks nothing
  calls.length = 0;
  store.select("k1", ["canopy"]);
  await settle();
  assert.equal(calls.filter((c) => c.url.includes("/parts/")).length, 0);
  // with nothing on, picking a part sets nothing up
  store.useStore.setState({ gizmo: null });
  store.select("k1", ["body"]);
  await settle();
  assert.equal(calls.filter((c) => c.url.includes("/parts/")).length, 0);
});

test("arrow-key nudges move the part, one undo step each, and reach the server", async () => {
  const store = await import("../src/state/store.ts");
  const o = object();
  o.params = [...o.params, ...moveParams("canopy")];
  o.values = { ...o.values, canopy__ux: 0.1, canopy__uy: 0, canopy__uz: 0 };
  store.useStore.setState({ objects: [o], selection: { key: "k1", partIds: ["canopy"] }, gizmo: "translate", past: [], future: [] });
  calls.length = 0;
  store.nudgePart("k1", "canopy", [0.02, 0, 0]);
  store.nudgePart("k1", "canopy", [0, -0.1, 0]);
  await settle();
  let v = store.getObject("k1")!.values;
  assert.ok(Math.abs(v.canopy__ux! - 0.12) < 1e-9 && Math.abs(v.canopy__uy! + 0.1) < 1e-9);
  assert.equal(store.useStore.getState().past.length, 2, "two undo steps");
  const sent = calls.filter((c) => c.url === "/api/objects/OBJ123/params").map((c) => c.body.values as Record<string, number>);
  assert.ok(sent.length >= 1, "the new values went to the server");
  assert.ok(Math.abs(sent.at(-1)!.canopy__uy! + 0.1) < 1e-9);
  store.undo();
  store.undo();
  await settle();
  v = store.getObject("k1")!.values;
  assert.ok(Math.abs(v.canopy__ux! - 0.1) < 1e-9 && Math.abs(v.canopy__uy!) < 1e-9, "undo puts it back");
  // a part without move controls is left alone
  calls.length = 0;
  store.nudgePart("k1", "body_missing", [0.02, 0, 0]);
  await settle();
  assert.equal(calls.length, 0);
});

test("zoom buttons ask the camera for one step each, in or out", async () => {
  const store = await import("../src/state/store.ts");
  const before = store.useStore.getState().zoomRequest?.n ?? 0;
  store.zoomCamera(1);
  assert.deepEqual(store.useStore.getState().zoomRequest, { n: before + 1, dir: 1 });
  store.zoomCamera(-1);
  assert.deepEqual(store.useStore.getState().zoomRequest, { n: before + 2, dir: -1 });
});
