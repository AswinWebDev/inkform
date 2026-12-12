/**
 * Finds a person's or character's joints in a picked photo region with MediaPipe Pose
 * Landmarker (Apache-2.0, runs in the browser). The library and its model
 * (public/models/pose_landmarker_full.task) load only the first time someone picks from a
 * photo, and are served by this app, so nothing is fetched from elsewhere.
 */
import type { PoseLandmarker } from "@mediapipe/tasks-vision";
import { figureStrokes, type ColourAt, type FigureStroke, type Joint } from "./figure.ts";
import { segmentItem, type ItemMask, type Rect } from "./segment.ts";

const MODEL = "/models/pose_landmarker_full.task";
let loading: Promise<PoseLandmarker> | null = null;

async function create(delegate: "GPU" | "CPU"): Promise<PoseLandmarker> {
  const [{ PoseLandmarker }, loader, binary] = await Promise.all([
    import("@mediapipe/tasks-vision"),
    import("@mediapipe/tasks-vision/vision_wasm_internal.js?url"),
    import("@mediapipe/tasks-vision/vision_wasm_internal.wasm?url"),
  ]);
  return PoseLandmarker.createFromOptions(
    { wasmLoaderPath: loader.default, wasmBinaryPath: binary.default },
    {
      baseOptions: { modelAssetPath: MODEL, delegate },
      runningMode: "IMAGE",
      numPoses: 1,
      minPoseDetectionConfidence: 0.3,
      minPosePresenceConfidence: 0.3,
    },
  );
}

function landmarker(): Promise<PoseLandmarker> {
  loading ??= create("GPU").catch(() => create("CPU"));
  loading.catch(() => (loading = null));
  return loading;
}

/** Starts loading the detector early (when the person opens the photo picker). */
export function warmPose() {
  landmarker().catch(() => {});
}

/**
 * The figure inside `box` of the photo as one stroke per body part (image pixels), or null
 * when there is no person or character there.
 */
export async function findFigure(photo: HTMLCanvasElement, box: Rect, mask?: ItemMask | null): Promise<FigureStroke[] | null> {
  const joints = await detectJoints(photo, box);
  if (!joints) return null;
  const img = photo.getContext("2d")!.getImageData(0, 0, photo.width, photo.height);
  // the picker treats the dragged box's edge as background, so a hat or a foot touching it drops out of
  // the silhouette: measure the figure on one found in a roomier box
  const g = 0.12;
  const x = Math.max(0, box.x - box.w * g);
  const y = Math.max(0, box.y - box.h * g);
  const roomy: Rect = { x, y, w: Math.min(photo.width, box.x + box.w * (1 + g)) - x, h: Math.min(photo.height, box.y + box.h * (1 + g)) - y };
  const whole = segmentItem({ width: img.width, height: img.height, data: img.data }, roomy, { inner: false })?.mask ?? mask;
  return figureStrokes(joints, whole, colourSampler(img));
}

/** The photo's average colour in a 5×5 patch around a point (image pixels). */
function colourSampler({ data, width, height }: ImageData): ColourAt {
  return ([x, y]) => {
    const sum: [number, number, number] = [0, 0, 0];
    let n = 0;
    for (let dy = -2; dy <= 2; dy++)
      for (let dx = -2; dx <= 2; dx++) {
        const px = Math.min(width - 1, Math.max(0, Math.round(x) + dx));
        const py = Math.min(height - 1, Math.max(0, Math.round(y) + dy));
        const i = (py * width + px) * 4;
        sum[0] += data[i]!;
        sum[1] += data[i + 1]!;
        sum[2] += data[i + 2]!;
        n++;
      }
    return [sum[0] / n, sum[1] / n, sum[2] / n];
  };
}

/** The 33 pose landmarks of the figure inside `box`, in image pixels, or null when there is none. */
export async function detectJoints(photo: HTMLCanvasElement, box: Rect): Promise<Joint[] | null> {
  const lm = await landmarker();
  // the box with some room around it, centred on a white square at most 640 px wide (the detector
  // squeezes what it gets into a square; a tall, narrow figure is found far more reliably this way)
  const m = Math.max(box.w, box.h) * 0.08;
  const x = Math.max(0, box.x - m);
  const y = Math.max(0, box.y - m);
  const w = Math.min(photo.width, box.x + box.w + m) - x;
  const h = Math.min(photo.height, box.y + box.h + m) - y;
  const side = Math.min(640, Math.max(w, h));
  const k = side / Math.max(w, h);
  const ox = (side - w * k) / 2;
  const oy = (side - h * k) / 2;
  const c = document.createElement("canvas");
  c.width = c.height = Math.max(1, Math.round(side));
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(photo, x, y, w, h, ox, oy, w * k, h * k);
  const res = lm.detect(c);
  const pose = res.landmarks[0];
  if (!pose || pose.length < 33) return null;
  // some builds leave visibility unset: fall back to presence, then to "seen"
  return pose.map((p) => ({
    x: x + (p.x * c.width - ox) / k,
    y: y + (p.y * c.height - oy) / k,
    v: Math.min(p.visibility || p.presence || 1, p.presence ?? 1),
  }));
}
