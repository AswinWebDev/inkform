/**
 * Picking an item out of a photo (src/draw/photo/segment.ts) on synthetic images,
 * and the drawing pad's shape tools (src/draw/shapes.ts).
 * Run: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fitImage, padToImage, segmentItem, type Img, type Pt } from "../src/draw/photo/segment.ts";
import { densify, dragBox, lineEnd, polygonPoints, shapePoints, translatePoints } from "../src/draw/shapes.ts";
import { cleanStroke } from "../shared/cleanup.ts";

function image(w: number, h: number, paint: (x: number, y: number) => [number, number, number]): Img {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = paint(x, y);
      const i = (y * w + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  return { width: w, height: h, data };
}

const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);

test("a red disc on white comes out as a round outline", () => {
  const img = image(320, 240, (x, y) => (Math.hypot(x - 160, y - 120) < 60 ? [210, 40, 50] : [245, 244, 240]));
  const seg = segmentItem(img, { x: 80, y: 40, w: 160, h: 160 })!;
  assert.ok(seg, "found the item");
  for (const p of seg.outline) assert.ok(Math.abs(dist(p, [160, 120]) - 60) < 4, `outline point ${p} is on the disc's edge`);
  assert.ok(seg.outline.length >= 12 && seg.outline.length < 400);
  assert.ok(Math.abs(seg.coverage - (Math.PI * 60 * 60) / (160 * 160)) < 0.08);
  assert.equal(seg.inner.length, 0, "a plain disc has nothing inside");
  assert.equal(seg.holes.length, 0);
});

test("a dark box on a gradient background, with a window inside", () => {
  const img = image(400, 300, (x, y) => {
    const inBox = x >= 120 && x < 280 && y >= 90 && y < 210;
    const inWin = x >= 160 && x < 220 && y >= 120 && y < 160;
    if (inWin) return [250, 215, 70];
    if (inBox) return [30, 60, 140];
    const t = x / 400;
    return [Math.round(200 + 40 * t), Math.round(200 + 30 * t), Math.round(190 + 10 * t)];
  });
  const seg = segmentItem(img, { x: 100, y: 70, w: 200, h: 160 })!;
  assert.ok(seg);
  const xs = seg.outline.map((p) => p[0]);
  const ys = seg.outline.map((p) => p[1]);
  assert.ok(Math.abs(Math.min(...xs) - 120) < 5 && Math.abs(Math.max(...xs) - 280) < 5, "left/right edges");
  assert.ok(Math.abs(Math.min(...ys) - 90) < 5 && Math.abs(Math.max(...ys) - 210) < 5, "top/bottom edges");
  assert.equal(seg.inner.length, 1, "the window is found");
  const wx = seg.inner[0]!.map((p) => p[0]);
  assert.ok(Math.abs(Math.min(...wx) - 160) < 6 && Math.abs(Math.max(...wx) - 220) < 6);
});

test("a ring keeps its hole, even with a hairline crack into it", () => {
  const img = image(300, 300, (x, y) => {
    const r = Math.hypot(x - 150, y - 150);
    const crack = y === 150 && x < 150;
    return r < 90 && r > 40 && !crack ? [40, 120, 60] : [235, 235, 228];
  });
  const seg = segmentItem(img, { x: 40, y: 40, w: 220, h: 220 })!;
  assert.ok(seg);
  assert.equal(seg.holes.length, 1, "the hole in the middle");
  for (const p of seg.holes[0]!) assert.ok(Math.abs(dist(p, [150, 150]) - 40) < 5);
  for (const p of seg.outline) assert.ok(Math.abs(dist(p, [150, 150]) - 90) < 5);
});

test("a mug-like silhouette splits into its body and its handle (with the handle's hole)", () => {
  const img = image(360, 300, (x, y) => {
    const body = x >= 90 && x < 230 && y >= 60 && y < 250;
    const r = Math.hypot(x - 232, y - 150);
    const handle = x >= 230 && r < 58 && r > 36;
    return body || handle ? [190, 40, 40] : [236, 234, 226];
  });
  const seg = segmentItem(img, { x: 70, y: 40, w: 250, h: 230 })!;
  assert.ok(seg);
  assert.equal(seg.holes.length, 1, "the handle's hole");
  assert.equal(seg.pieces?.length, 2, "body + handle");
  const [body, handle] = seg.pieces!;
  const bx = body!.map((p) => p[0]);
  // the body keeps a small bump where the handle joins it
  assert.ok(Math.max(...bx) < 256, "the body stops about where the handle starts");
  const hx = handle!.map((p) => p[0]);
  assert.ok(Math.min(...hx) > 235 && Math.max(...hx) > 285, "the handle is the part sticking out");
});

test("an empty box or one with nothing in it gives nothing", () => {
  const img = image(200, 200, () => [240, 240, 240]);
  assert.equal(segmentItem(img, { x: 50, y: 50, w: 4, h: 4 }), null);
});

test("photo placement and pad-to-image mapping", () => {
  const place = fitImage({ width: 1600, height: 900 }, [800, 560]);
  assert.ok(place.w <= 800 && place.h <= 560 && Math.abs(place.w / place.h - 16 / 9) < 1e-6);
  const r = padToImage({ x: place.x, y: place.y, w: place.w / 2, h: place.h / 2 }, place, { width: 1600, height: 900 });
  assert.deepEqual([Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h)], [0, 0, 800, 450]);
});

test("shape tools: exact corners, closed outlines, Shift and Alt", () => {
  const rect = shapePoints("rect", [10, 10], [110, 60])!;
  for (const c of [[10, 10], [110, 10], [110, 60], [10, 60]]) assert.ok(rect.some((p) => p[0] === c[0] && p[1] === c[1]), `corner ${c}`);
  assert.deepEqual(rect[0]!.slice(0, 2), rect[rect.length - 1]!.slice(0, 2), "closed");
  // Shift: a square; Alt: from the centre
  assert.deepEqual(dragBox([0, 0], [40, 10], { square: true }), { x0: 0, x1: 40, y0: 0, y1: 40 });
  assert.deepEqual(dragBox([50, 50], [70, 60], { fromCenter: true }), { x0: 30, x1: 70, y0: 40, y1: 60 });
  // Shift on a line: 45° steps
  const e = lineEnd([0, 0], [100, 8], true);
  assert.equal(e[1], 0);
  // a circle is round and clean-up reads it as a circle
  const circle = shapePoints("ellipse", [0, 0], [200, 200], { square: true })!;
  for (const p of circle) assert.ok(Math.abs(Math.hypot(p[0]! - 100, p[1]! - 100) - 100) < 1.5);
  const cleaned = cleanStroke(circle.map((p) => [p[0]! / 100 - 1, 1 - p[1]! / 100] as [number, number]));
  assert.equal(cleaned.kind, "circle", "clean-up reads the circle tool as an exact circle");
  assert.ok(cleaned.closed);
  // every outline tool makes a closed shape inside its box; tiny drags are clicks
  for (const tool of ["roundrect", "triangle", "diamond", "star", "heart"] as const) {
    const pts = shapePoints(tool, [0, 0], [120, 100])!;
    assert.ok(pts.length > 6, tool);
    for (const p of pts) assert.ok(p[0]! >= -0.1 && p[0]! <= 120.1 && p[1]! >= -0.1 && p[1]! <= 100.1, tool);
    assert.deepEqual(pts[0]!.slice(0, 2), pts[pts.length - 1]!.slice(0, 2), `${tool} closed`);
  }
  assert.equal(shapePoints("rect", [5, 5], [7, 6]), null);
  // the heart's dip is at the top (pad y grows downward)
  const heart = shapePoints("heart", [0, 0], [100, 100])!;
  const bottom = heart.reduce((a, p) => (p[1]! > a[1]! ? p : a));
  assert.ok(Math.abs(bottom[0]! - 50) < 3, "the heart's point is at the bottom middle");
  // polygon and move
  assert.equal(polygonPoints([[0, 0], [10, 0]]), null);
  assert.ok(polygonPoints([[0, 0], [60, 0], [30, 40]])!.length > 10);
  assert.deepEqual(translatePoints([[1, 2, 0.5]], 10, -2), [[11, 0, 0.5]]);
  assert.equal(densify([[0, 0], [30, 0]], false, 10).length, 4);
});

test("photos: only checked JPEG/PNG data URLs of a sane size get through", async () => {
  const { parsePhoto } = await import("../server/photo.ts");
  const png = Buffer.alloc(33);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(0x0d0a1a0a, 4);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  const ok = parsePhoto(`data:image/png;base64,${png.toString("base64")}`);
  assert.ok(ok && typeof ok === "object" && ok.width === 640 && ok.height === 480);
  // a baseline JPEG: SOI, APP0, SOF0 with 300 x 200
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xc8, 0x01, 0x2c, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const j = parsePhoto(`data:image/jpeg;base64,${jpg.toString("base64")}`);
  assert.ok(j && typeof j === "object" && j.width === 300 && j.height === 200 && j.mime === "image/jpeg");
  assert.equal(parsePhoto(undefined), null);
  assert.equal(typeof parsePhoto("data:image/svg+xml;base64,PHN2Zz4="), "string", "no SVG");
  assert.equal(typeof parsePhoto(`data:image/jpeg;base64,${png.toString("base64")}`), "string", "a PNG labelled JPEG is refused");
  const huge = Buffer.from(png);
  huge.writeUInt32BE(9000, 16);
  assert.equal(typeof parsePhoto(`data:image/png;base64,${huge.toString("base64")}`), "string", "too many pixels");
  assert.equal(typeof parsePhoto("x".repeat(3_000_000)), "string");
});
