/**
 * The webcam and MediaPipe Hand Landmarker. Camera frames stay in a <video> element that is never
 * added to the page and never drawn: the only thing that leaves this module is 21 landmarks per
 * hand. Nothing is uploaded, stored or logged, and no microphone is requested. The library and its
 * model (public/models/hand_landmarker.task) are served by this app.
 * Settings and the frame loop follow the author's own ECLIPSE (src/input/camera.ts, MIT).
 */
import type { HandLandmarker } from "@mediapipe/tasks-vision";
import type { Landmarks, World } from "./geometry.ts";
import { fromCamera, HandRegistry, type TrackedHand } from "./registry.ts";
import { CAM_W } from "./tracking.ts";

export type CameraState = "off" | "starting" | "on" | "denied" | "unavailable" | "error";

/** Where hands come from: the camera, or synthetic hands (?sim). Landmarks in camera units. */
export interface HandSource {
  /** height of the picture in camera units (CAM_W across) */
  camH: number;
  view(now: number): TrackedHand[];
  stop(): void;
  /** a short description for the status line */
  info(): string;
}

export const MODEL = "/models/hand_landmarker.task";

/** Tracker and camera settings (proven in ECLIPSE). */
export const TRACK = {
  minHandDetectionConfidence: 0.5,
  minHandPresenceConfidence: 0.4,
  minTrackingConfidence: 0.35,
  video: { width: { ideal: 1280 }, height: { ideal: 720 }, aspectRatio: { ideal: 16 / 9 }, frameRate: { ideal: 60, max: 60 } },
  /** one inference slower than this (ms) for `slowFrames` frames in a row drops the camera to a smaller picture, once */
  slowMs: 26,
  slowFrames: 45,
  /** slower than this (ms) on average: infer on every other frame */
  skipMs: 24,
} as const;

/** Why the camera did not start, in words for the person. */
export function cameraError(err: unknown): { state: CameraState; message: string } {
  const name = (err as DOMException)?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError") return { state: "denied", message: "Camera permission was not granted. Allow the camera for this site in the address bar, then try again." };
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") return { state: "unavailable", message: "No camera was found." };
  if (name === "NotReadableError" || name === "AbortError") return { state: "unavailable", message: "The camera is in use by another app." };
  return { state: "error", message: "The camera could not be started." };
}

async function createLandmarker(delegate: "GPU" | "CPU"): Promise<HandLandmarker> {
  const [{ HandLandmarker }, loader, binary] = await Promise.all([
    import("@mediapipe/tasks-vision"),
    import("@mediapipe/tasks-vision/vision_wasm_internal.js?url"),
    import("@mediapipe/tasks-vision/vision_wasm_internal.wasm?url"),
  ]);
  return HandLandmarker.createFromOptions(
    { wasmLoaderPath: loader.default, wasmBinaryPath: binary.default },
    {
      baseOptions: { modelAssetPath: MODEL, delegate },
      runningMode: "VIDEO",
      numHands: 2,
      minHandDetectionConfidence: TRACK.minHandDetectionConfidence,
      minHandPresenceConfidence: TRACK.minHandPresenceConfidence,
      minTrackingConfidence: TRACK.minTrackingConfidence,
    },
  );
}

export class CameraHands implements HandSource {
  camH = (CAM_W * 9) / 16;
  readonly registry = new HandRegistry();
  /** smoothed cost of one inference (ms), detections per second, and what the camera delivers */
  inferMs = 0;
  fps = 0;
  resolution = "";
  private video: HTMLVideoElement | null = null;
  private stream: MediaStream | null = null;
  private landmarker: HandLandmarker | null = null;
  private raf = 0;
  private running = false;
  private lastVideoTime = -1;
  private parity = false;
  private slow = 0;
  private steppedDown = false;
  private frames = 0;
  private fpsT = 0;
  private onLost: (message: string) => void;

  /** `onLost`: the camera went away while running (unplugged, taken by another app). */
  constructor(onLost: (message: string) => void) {
    this.onLost = onLost;
  }

  async start(): Promise<{ state: CameraState; message: string }> {
    if (!navigator.mediaDevices?.getUserMedia) return { state: "unavailable", message: "This browser cannot open a camera here." };
    try {
      // video only: no audio is ever requested
      this.stream = await navigator.mediaDevices.getUserMedia({ video: { ...TRACK.video, facingMode: "user" }, audio: false });
    } catch (err) {
      return cameraError(err);
    }
    try {
      try {
        this.landmarker = await createLandmarker("GPU");
      } catch {
        this.landmarker = await createLandmarker("CPU");
      }
      // a private, detached element: never added to the document, never drawn
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = this.stream;
      await video.play();
      this.video = video;
    } catch (err) {
      console.warn("[hands] tracking could not load", err);
      this.stop();
      return { state: "error", message: "Hand tracking could not be loaded. If you run Inkform yourself, fetch the model with: npm run hands:model" };
    }
    for (const t of this.stream?.getVideoTracks() ?? []) t.addEventListener("ended", () => this.running && this.onLost("The camera was disconnected."));
    this.describe();
    this.running = true;
    this.loop();
    return { state: "on", message: "" };
  }

  private loop = (): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.loop);
    const video = this.video,
      lmk = this.landmarker;
    if (!video || !lmk || video.readyState < 2 || !video.videoWidth) return;
    // only a new frame is worth an inference: stale frames are skipped, never queued
    if (video.currentTime === this.lastVideoTime) return;
    // a slow machine (no GPU) infers on every other frame so the page keeps its frame rate
    this.parity = !this.parity;
    if (this.inferMs > TRACK.skipMs && this.parity) return;
    this.lastVideoTime = video.currentTime;
    this.camH = (CAM_W * video.videoHeight) / video.videoWidth;
    const now = performance.now();
    let detections: Landmarks[] = [];
    let worlds: (World | null)[] = [];
    try {
      const res = lmk.detectForVideo(video, now);
      detections = (res.landmarks ?? []).map((hand) => hand.map((p) => fromCamera(p.x, p.y, this.camH)));
      // the same hands in 3D (metres): pinches and finger counts are read from these, at any angle
      worlds = detections.map((_, i) => res.worldLandmarks?.[i]?.map((p) => ({ x: p.x, y: p.y, z: p.z })) ?? null);
    } catch {
      /* a failed frame is a frame with no hands */
    }
    this.inferMs += (performance.now() - now - this.inferMs) * 0.1;
    this.slow = this.inferMs > TRACK.slowMs ? this.slow + 1 : 0;
    if (this.slow > TRACK.slowFrames && !this.steppedDown) this.stepDown();
    this.registry.update(detections, now, worlds);
    this.frames++;
    if (now - this.fpsT > 1000) {
      this.fps = Math.round((this.frames * 1000) / (now - this.fpsT));
      this.frames = 0;
      this.fpsT = now;
    }
  };

  view(now: number): TrackedHand[] {
    return this.registry.view(now);
  }

  /** A machine that cannot keep up with the sharp picture gets a smaller one, once. */
  private stepDown(): void {
    this.steppedDown = true;
    const track = this.stream?.getVideoTracks()[0];
    void track
      ?.applyConstraints({ width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 30 } })
      .then(() => this.describe())
      .catch(() => {
        /* keep the picture we have */
      });
  }

  private describe(): void {
    const st = this.stream?.getVideoTracks()[0]?.getSettings();
    this.resolution = st ? `${st.width ?? "?"}×${st.height ?? "?"} at ${Math.round(st.frameRate ?? 0)} fps` : "";
  }

  info(): string {
    return [this.resolution, this.fps ? `${this.fps} detections/s` : "", this.inferMs ? `${Math.round(this.inferMs)} ms each` : ""].filter(Boolean).join(" · ");
  }

  /** Releases the camera: every track stops. Safe to call at any time. */
  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.video) {
      this.video.pause();
      this.video.srcObject = null;
      this.video = null;
    }
    try {
      this.landmarker?.close();
    } catch {
      /* already closed */
    }
    this.landmarker = null;
    this.registry.clear();
  }
}
