/**
 * Builds two hand-written concrete models in Blender, exports GLBs and renders
 * preview images. Usage: npx tsx scripts/blender-smoke.ts
 */
import path from "node:path";
import { blender, shutdownBlender } from "../server/blender/pool.ts";
import { ROOT } from "../server/env.ts";

const out = path.join(ROOT, "data", "smoke");

const plane = [
  {
    id: "fuselage",
    shapes: [
      {
        type: "loft",
        axis: "x",
        sections: [
          { at: -1.0, size: [0.1, 0.06], center: [0.12, 0] },
          { at: -0.6, size: [0.24, 0.2], center: [0.05, 0] },
          { at: 0.0, size: [0.32, 0.3], center: [0, 0] },
          { at: 0.55, size: [0.27, 0.26], center: [-0.01, 0] },
          { at: 0.95, size: [0.12, 0.12], center: [-0.03, 0] },
          { at: 1.08, size: [0.01, 0.01], center: [-0.04, 0] },
        ],
      },
    ],
    smooth: 1,
    material: { color: "#e9edf2", finish: "glossy" },
  },
  {
    id: "wings",
    shapes: [
      {
        type: "extrude",
        plane: "XZ",
        points: [
          [0.2, 0.1],
          [-0.15, 0.1],
          [-0.22, 0.46],
          [0.02, 0.48],
        ],
        depth: 0.05,
        offset: -0.06,
        round: 0.02,
      },
    ],
    mirror: "z",
    pivot: [0.02, -0.06, 0.12],
    rotate: [0, 0, 0],
    material: { color: "#e2463b", finish: "glossy" },
  },
  {
    id: "tail_fins",
    shapes: [
      {
        type: "extrude",
        plane: "XY",
        points: [
          [-1.02, 0.12],
          [-0.72, 0.12],
          [-0.9, 0.44],
          [-1.04, 0.44],
        ],
        depth: 0.03,
        offset: 0.1,
        round: 0.012,
      },
    ],
    mirror: "z",
    material: { color: "#e2463b", finish: "glossy" },
  },
  {
    id: "stabilizers",
    shapes: [
      {
        type: "extrude",
        plane: "XZ",
        points: [
          [-0.98, 0.04],
          [-0.74, 0.04],
          [-0.86, 0.3],
          [-1.0, 0.3],
        ],
        depth: 0.025,
        offset: 0.11,
        round: 0.01,
      },
    ],
    mirror: "z",
    material: { color: "#e9edf2", finish: "glossy" },
  },
  {
    id: "cockpit",
    shapes: [{ type: "ellipsoid", center: [0.55, 0.11, 0], radii: [0.2, 0.08, 0.09] }],
    material: { color: "#7fc4e8", finish: "glass" },
  },
];

const teapot = [
  {
    id: "body",
    shapes: [
      {
        type: "lathe",
        axis: "y",
        profile: [
          [0.0, -0.45],
          [0.33, -0.45],
          [0.5, -0.32],
          [0.56, -0.1],
          [0.5, 0.1],
          [0.36, 0.2],
          [0.27, 0.22],
        ],
      },
    ],
    material: { color: "#3f7fbf", finish: "ceramic" },
  },
  {
    id: "lid",
    shapes: [
      {
        type: "lathe",
        axis: "y",
        profile: [
          [0.29, 0.21],
          [0.27, 0.29],
          [0.13, 0.35],
          [0.0, 0.36],
        ],
      },
      { type: "ellipsoid", center: [0, 0.41, 0], radii: [0.06, 0.06, 0.06] },
    ],
    material: { color: "#f2efe6", finish: "ceramic" },
  },
  {
    id: "spout",
    shapes: [
      {
        type: "tube",
        points: [
          [0.42, -0.18, 0],
          [0.66, -0.06, 0],
          [0.76, 0.14, 0],
          [0.88, 0.26, 0],
        ],
        radius: 0.085,
        radiusEnd: 0.035,
      },
    ],
    material: { color: "#3f7fbf", finish: "ceramic" },
  },
  {
    id: "handle",
    shapes: [
      {
        type: "tube",
        points: [
          [-0.46, 0.06, 0],
          [-0.68, 0.16, 0],
          [-0.82, 0.0, 0],
          [-0.72, -0.22, 0],
          [-0.5, -0.27, 0],
        ],
        radius: 0.038,
        caps: "round",
      },
    ],
    pivot: [-0.48, -0.1, 0],
    material: { color: "#f2efe6", finish: "ceramic" },
  },
];

const pool = blender();
try {
  const version = await pool.ready();
  console.log("Blender", version);
  for (const [name, parts] of [
    ["plane", plane],
    ["teapot", teapot],
  ] as const) {
    const t0 = performance.now();
    const res = await pool.run({
      cmd: "build_object",
      parts,
      glb: path.join(out, `${name}.glb`),
      renders: [
        { name: "front", path: path.join(out, `${name}-front.png`) },
        { name: "three_quarter", path: path.join(out, `${name}-3q.png`) },
      ],
      renderSize: 480,
    });
    console.log(name, `${Math.round(performance.now() - t0)} ms`, JSON.stringify(res.stats), "export", res.exportMs, "render", res.renderMs);
    // per-part rebuild timing
    const t1 = performance.now();
    const one = await pool.run({ cmd: "build_part", part: parts[1], glb: path.join(out, `${name}-part.glb`) });
    console.log(`  single part rebuild ${Math.round(performance.now() - t1)} ms`, JSON.stringify(one.stats));
  }
} finally {
  shutdownBlender();
}
