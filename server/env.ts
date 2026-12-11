import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

config({ path: path.join(ROOT, ".env"), quiet: true });

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export const env = {
  /** API_PORT wins so dev tools that set PORT for the web server don't collide with the API. */
  port: num("API_PORT", num("PORT", 8787)),
  veniceApiKey: process.env.VENICE_API_KEY ?? "",
  veniceBaseUrl: process.env.VENICE_BASE_URL ?? "https://api.venice.ai/api/v1",
  /** Reads the sketch image and writes the modeling plan. Must support vision. */
  modelPlanner: process.env.VENICE_MODEL_PLANNER ?? "deepseek-v4-1-flash",
  /** Compares Blender renders with the sketch and proposes corrections. Must support vision. */
  modelVerifier: process.env.VENICE_MODEL_VERIFIER ?? process.env.VENICE_MODEL_PLANNER ?? "deepseek-v4-1-flash",
  /** Writes OpenUI Lang control panels. */
  modelUi: process.env.VENICE_MODEL_UI ?? "deepseek-v4-1-flash",
  /** Second opinion on how the drawing was read (runs after the object is ready). */
  modelReviewer: process.env.VENICE_MODEL_REVIEWER ?? "minimax-m4",
  /** Used automatically when a primary model call fails. Supports vision. */
  modelFallback: process.env.VENICE_MODEL_FALLBACK ?? "minimax-m4",
  blenderPath:
    process.env.BLENDER_PATH ??
    (process.platform === "darwin"
      ? path.join(process.env.HOME ?? "", "Applications/Blender.app/Contents/MacOS/Blender")
      : "blender"),
  blenderWorkers: num("BLENDER_WORKERS", 2),
  dataDir: process.env.DATA_DIR ?? path.join(ROOT, "data"),
  /** Max new objects per client IP per hour on the public demo. */
  generationsPerHour: num("GENERATIONS_PER_HOUR", 30),
};

export function requireVeniceKey(): string {
  if (!env.veniceApiKey) {
    throw new Error("VENICE_API_KEY is not set. Copy .env.example to .env and add your key.");
  }
  return env.veniceApiKey;
}
