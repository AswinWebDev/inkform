/**
 * Materials for the looks: Real (physically based, with procedural bark,
 * stone, wood, leaf, fabric and brushed-metal textures), Clay, Toon and
 * Low-poly. Textures are generated once in the browser: tileable noise turned
 * into colour variation, roughness and normal maps. No image files.
 */
import * as THREE from "three";
import type { PartLook, RealMaterial, Style } from "../../shared/look.ts";
import type { Finish } from "../../shared/plan.ts";
import { partMaterial } from "./assets.ts";

// ------------------------------------------------------------------ tileable noise

function hash(x: number, y: number, seed: number) {
  let h = x * 374761393 + y * 668265263 + seed * 982451653;
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** Value noise that wraps every `period` cells, so textures tile without seams. */
function noise(x: number, y: number, period: number, seed: number) {
  const xi = Math.floor(x),
    yi = Math.floor(y);
  const xf = x - xi,
    yf = y - yi;
  const w = (i: number) => ((i % period) + period) % period;
  const a = hash(w(xi), w(yi), seed),
    b = hash(w(xi + 1), w(yi), seed),
    c = hash(w(xi), w(yi + 1), seed),
    d = hash(w(xi + 1), w(yi + 1), seed);
  const u = xf * xf * (3 - 2 * xf),
    v = yf * yf * (3 - 2 * yf);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(x: number, y: number, period: number, octaves: number, seed: number) {
  let sum = 0,
    amp = 0.5,
    f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise(x * f, y * f, period * f, seed + o * 17);
    amp *= 0.5;
    f *= 2;
  }
  return sum;
}

type TexKind = "bark" | "stone" | "wood" | "leaves" | "fabric" | "brushed" | "fine" | "grass";

const SIZE = 256;

/** Height in 0..1 at texel (u, v) in 0..1 for each texture kind. */
function height(kind: TexKind, u: number, v: number): number {
  switch (kind) {
    case "bark": {
      // long vertical ridges broken by cracks
      const n = fbm(u * 6, v * 1.5, 6, 4, 3);
      const ridge = 1 - Math.abs(Math.sin((u * 10 + n * 2.2) * Math.PI));
      return 0.55 * ridge + 0.45 * fbm(u * 16, v * 4, 16, 3, 9);
    }
    case "stone":
      return 0.7 * fbm(u * 5, v * 5, 5, 5, 4) + 0.3 * (hash(Math.floor(u * 128), Math.floor(v * 128), 2) > 0.92 ? 0.2 : 0.6);
    case "wood": {
      const n = fbm(u * 2, v * 8, 2, 3, 5);
      return 0.5 + 0.5 * Math.sin((u * 24 + n * 6) * Math.PI);
    }
    case "leaves": {
      // overlapping leaf blotches: bright tips, darker gaps
      const big = fbm(u * 6, v * 6, 6, 3, 6);
      const small = fbm(u * 20, v * 20, 20, 2, 13);
      return Math.min(1, Math.max(0, 0.65 * big + 0.35 * small + (small > 0.55 ? 0.12 : -0.05)));
    }
    case "fabric":
      return 0.5 + 0.25 * Math.sin(u * 128 * Math.PI) * Math.sin(v * 128 * Math.PI) + 0.25 * fbm(u * 32, v * 32, 32, 2, 7);
    case "brushed":
      return fbm(u * 2, v * 96, 2, 3, 8);
    case "grass":
      return fbm(u * 40, v * 3, 40, 3, 11);
    default:
      return fbm(u * 24, v * 24, 24, 3, 10);
  }
}

interface TexSet {
  map: THREE.Texture;
  roughnessMap: THREE.Texture;
  normalMap: THREE.Texture;
}

const texCache = new Map<TexKind, TexSet>();

function makeTextures(kind: TexKind): TexSet {
  const cached = texCache.get(kind);
  if (cached) return cached;
  const h = new Float32Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) h[y * SIZE + x] = height(kind, x / SIZE, y / SIZE);
  const mk = (fill: (i: number, x: number, y: number) => [number, number, number]) => {
    const data = new Uint8Array(SIZE * SIZE * 4);
    for (let y = 0; y < SIZE; y++)
      for (let x = 0; x < SIZE; x++) {
        const i = y * SIZE + x;
        const [r, g, b] = fill(i, x, y);
        data.set([r, g, b, 255], i * 4);
      }
    const t = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 4;
    t.needsUpdate = true;
    return t;
  };
  const at = (x: number, y: number) => h[((y + SIZE) % SIZE) * SIZE + ((x + SIZE) % SIZE)]!;
  const strength = kind === "bark" || kind === "stone" ? 5 : kind === "fabric" || kind === "brushed" ? 1.5 : 3;
  const set: TexSet = {
    // colour variation: multiplies the part colour
    map: mk((i) => {
      const c = Math.round(255 * (0.72 + 0.28 * h[i]!));
      return [c, c, c];
    }),
    roughnessMap: mk((i) => {
      const c = Math.round(255 * (0.75 + 0.25 * (1 - h[i]!)));
      return [c, c, c];
    }),
    normalMap: mk((_i, x, y) => {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      const n = new THREE.Vector3(-dx, -dy, 1).normalize();
      return [Math.round((n.x * 0.5 + 0.5) * 255), Math.round((n.y * 0.5 + 0.5) * 255), Math.round((n.z * 0.5 + 0.5) * 255)];
    }),
  };
  set.map.colorSpace = THREE.SRGBColorSpace;
  texCache.set(kind, set);
  return set;
}

// ------------------------------------------------------------------ real materials

const REAL: Record<RealMaterial, { params: THREE.MeshPhysicalMaterialParameters; tex?: TexKind; normal?: number; repeat?: number }> = {
  bark: { params: { roughness: 0.95, metalness: 0 }, tex: "bark", normal: 1.4, repeat: 1.5 },
  leaves: { params: { roughness: 0.72, metalness: 0, sheen: 0.35, sheenRoughness: 0.6, sheenColor: new THREE.Color("#c8f0a0") }, tex: "leaves", normal: 0.7, repeat: 2 },
  grass: { params: { roughness: 0.8, metalness: 0 }, tex: "grass", normal: 0.8, repeat: 2 },
  wood: { params: { roughness: 0.55, metalness: 0, clearcoat: 0.15, clearcoatRoughness: 0.5 }, tex: "wood", normal: 0.4, repeat: 1 },
  stone: { params: { roughness: 0.88, metalness: 0 }, tex: "stone", normal: 1.2, repeat: 1.5 },
  painted_metal: { params: { roughness: 0.3, metalness: 0.3, clearcoat: 0.7, clearcoatRoughness: 0.08 } },
  brushed_metal: { params: { roughness: 0.38, metalness: 1 }, tex: "brushed", normal: 0.25, repeat: 1 },
  chrome: { params: { roughness: 0.05, metalness: 1 } },
  glass: { params: { roughness: 0.03, metalness: 0, transmission: 1, thickness: 0.3, ior: 1.5 } },
  rubber: { params: { roughness: 0.88, metalness: 0 }, tex: "fine", normal: 0.35, repeat: 6 },
  plastic: { params: { roughness: 0.38, metalness: 0, clearcoat: 0.2 } },
  ceramic: { params: { roughness: 0.12, metalness: 0, clearcoat: 0.9, clearcoatRoughness: 0.06 } },
  fabric: { params: { roughness: 0.95, metalness: 0, sheen: 0.8, sheenRoughness: 0.7 }, tex: "fabric", normal: 0.6, repeat: 3 },
  skin: { params: { roughness: 0.55, metalness: 0, sheen: 0.25, sheenRoughness: 0.5 }, tex: "fine", normal: 0.15, repeat: 3 },
  fur: { params: { roughness: 1, metalness: 0, sheen: 1, sheenRoughness: 0.4 }, tex: "fine", normal: 0.6, repeat: 6 },
  water: { params: { roughness: 0.05, metalness: 0, transmission: 0.85, thickness: 0.5, ior: 1.33 } },
  emissive: { params: { roughness: 0.4, metalness: 0, emissiveIntensity: 2.2 } },
};

const cache = new Map<string, THREE.Material>();

let toonGradient: THREE.DataTexture | null = null;
function gradient() {
  if (!toonGradient) {
    toonGradient = new THREE.DataTexture(new Uint8Array([70, 70, 70, 255, 160, 160, 160, 255, 255, 255, 255, 255]), 3, 1, THREE.RGBAFormat);
    toonGradient.magFilter = toonGradient.minFilter = THREE.NearestFilter;
    toonGradient.needsUpdate = true;
  }
  return toonGradient;
}

/** The material a part wears in the object's current look. */
export function lookMaterial(style: Style | undefined, color: string, finish: Finish, look: PartLook | undefined, vertexColors: boolean): THREE.Material {
  const s = style ?? "sketch";
  if (s === "sketch" || (s === "real" && !look)) return partMaterial(color, finish);
  const key = `${s}|${color}|${finish}|${look?.material ?? ""}|${look?.color ?? ""}|${vertexColors ? 1 : 0}`;
  let m = cache.get(key);
  if (m) return m;
  switch (s) {
    case "real": {
      const spec = REAL[look!.material] ?? REAL.plastic;
      const mat = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(look!.color), ...spec.params, vertexColors });
      if (look!.material === "emissive") mat.emissive = new THREE.Color(look!.color);
      if (look!.material === "water") mat.color = new THREE.Color(look!.color).lerp(new THREE.Color("#ffffff"), 0.5);
      if (spec.tex) {
        const t = makeTextures(spec.tex);
        const rep = spec.repeat ?? 1;
        const cloneRep = (tex: THREE.Texture) => {
          const c = tex.clone();
          c.repeat.set(rep, rep);
          c.needsUpdate = true;
          return c;
        };
        // colour variation only on natural materials; manufactured ones stay clean
        if (["bark", "leaves", "grass", "wood", "stone", "fabric", "fur"].includes(look!.material)) mat.map = cloneRep(t.map);
        mat.roughnessMap = cloneRep(t.roughnessMap);
        mat.normalMap = cloneRep(t.normalMap);
        mat.normalScale = new THREE.Vector2(spec.normal ?? 1, spec.normal ?? 1);
      }
      m = mat;
      break;
    }
    case "clay": {
      const c = new THREE.Color(color).lerp(new THREE.Color("#efe4d6"), 0.42);
      m = new THREE.MeshStandardMaterial({ color: c, roughness: 0.92, metalness: 0, vertexColors });
      break;
    }
    case "toon": {
      // cartoon colours: a little brighter and more saturated than the drawing's
      const c = new THREE.Color(color);
      const hsl = { h: 0, s: 0, l: 0 };
      c.getHSL(hsl);
      c.setHSL(hsl.h, Math.min(1, hsl.s * 1.25 + 0.05), Math.min(0.78, hsl.l * 1.05 + 0.04));
      m = new THREE.MeshToonMaterial({ color: c, gradientMap: gradient(), vertexColors });
      break;
    }
    case "lowpoly":
      m = new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness: 0.62, metalness: 0, flatShading: true, vertexColors });
      break;
    default:
      return partMaterial(color, finish);
  }
  cache.set(key, m);
  return m;
}
