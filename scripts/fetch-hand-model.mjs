// Downloads MediaPipe's hand landmark model (float16) from Google's official model bucket into
// public/models/, so "Use hands" loads it from this app and nothing is fetched from elsewhere while
// it runs. Runs before `npm run dev` and `npm run build`; does nothing when the model is already
// there. A failed download only warns: the app works without it, "Use hands" then says so.
//   node scripts/fetch-hand-model.mjs [--force]
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "public/models/hand_landmarker.task");

const have = await stat(target).then(
  (s) => s.size > 1_000_000,
  () => false,
);
if (have && !process.argv.includes("--force")) {
  console.log("[hands] hand_landmarker.task already present");
} else {
  try {
    const res = await fetch(MODEL_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1_000_000) throw new Error(`unexpected size ${buf.length}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(`${target}.tmp`, buf);
    await rename(`${target}.tmp`, target);
    console.log(`[hands] downloaded hand_landmarker.task (${(buf.length / 1e6).toFixed(1)} MB)`);
  } catch (err) {
    console.warn(`[hands] could not download the hand model (${err.message}); "Use hands" will not work until it is fetched: npm run hands:model`);
  }
}
