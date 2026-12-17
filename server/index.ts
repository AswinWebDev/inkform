import fs from "node:fs";
import { parsePhoto } from "./photo.ts";
import path from "node:path";
import express, { type Request, type Response } from "express";
import { FINISHES } from "../shared/plan.ts";
import { blender, shutdownBlender } from "./blender/pool.ts";
import { contentSecurityPolicy } from "./csp.ts";
import { env, ROOT } from "./env.ts";
import { prewarmPanels, streamPanel } from "./llm/panel.ts";
import { addDrawn, remix } from "./llm/remix.ts";
import { makeReal } from "./llm/real.ts";
import { editPart, PART_OPS, revert, snapshot, type PartOp } from "./edit.ts";
import { exportObject, friendlyError, generate, setMaterial, setParams, setStyle, type JobEvent } from "./pipeline.ts";
import { STYLES, type Style } from "../shared/look.ts";
import { normalizeStrokes, strokeLabel, type RawStroke } from "../shared/geometry.ts";
import { cloneObject, createObject, flushAll, getObject, loadScene, manifest, OBJECTS_DIR, saveScene } from "./store.ts";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(express.json({ limit: "3mb" }));

// ------------------------------------------------------------ rate limiting
const hits = new Map<string, number[]>();
function allowGeneration(req: Request): boolean {
  const ip = req.ip ?? "local";
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  if (list.length >= env.generationsPerHour) {
    hits.set(ip, list);
    return false;
  }
  list.push(now);
  hits.set(ip, list);
  return true;
}

function ndjson(res: Response) {
  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  let open = true;
  res.on("close", () => (open = false));
  return {
    send(e: unknown) {
      if (open) res.write(JSON.stringify(e) + "\n");
    },
    end() {
      if (open) res.end();
    },
  };
}

function validateStrokes(body: unknown): RawStroke[] | string {
  const strokes = (body as { strokes?: unknown })?.strokes;
  if (!Array.isArray(strokes) || strokes.length === 0) return "Draw something first.";
  if (strokes.length > 400) return "That drawing has too many strokes (max 400).";
  let points = 0;
  const out: RawStroke[] = [];
  for (const s of strokes) {
    const pts = (s as { points?: unknown })?.points;
    if (!Array.isArray(pts)) continue;
    points += pts.length;
    const { id, label, width } = s as { id?: string; label?: unknown; width?: unknown };
    out.push({
      id,
      points: pts.slice(0, 4000) as number[][],
      ...(strokeLabel(label) ? { label: strokeLabel(label) } : {}),
      ...(typeof width === "number" && Number.isFinite(width) && width > 0 && width < 10_000 ? { width } : {}),
    });
  }
  if (points > 60_000) return "That drawing is too detailed.";
  if (out.every((s) => s.points.length < 2)) return "Draw a few lines first.";
  return out;
}

// ------------------------------------------------------------ API
app.get("/api/health", async (_req, res) => {
  let blenderVersion = "";
  try {
    blenderVersion = await Promise.race([blender().ready(), new Promise<string>((r) => setTimeout(() => r("starting"), 2000))]);
  } catch {
    blenderVersion = "unavailable";
  }
  res.json({ ok: true, blender: blenderVersion, models: { planner: env.modelPlanner, ui: env.modelUi, fallback: env.modelFallback }, finishes: FINISHES });
});

app.post("/api/objects", async (req, res) => {
  const strokes = validateStrokes(req.body);
  if (typeof strokes === "string") return void res.status(400).json({ error: strokes });
  if (!allowGeneration(req)) return void res.status(429).json({ error: "You've made a lot of objects this hour. Try again a bit later." });
  const { strokes: norm } = normalizeStrokes(strokes);
  const hint = typeof req.body?.hint === "string" ? req.body.hint.slice(0, 200) : undefined;
  const photo = parsePhoto(req.body?.photo);
  if (typeof photo === "string") return void res.status(400).json({ error: photo });
  const obj = createObject(norm, hint, photo ?? undefined);
  const out = ndjson(res);
  out.send({ type: "object", id: obj.id } satisfies JobEvent);
  // keep generating even if the browser disconnects; the result is stored
  await generate(obj, { emit: (e) => out.send(e) });
  out.end();
  if (obj.status === "ready") prewarmPanels(obj).catch((e) => console.warn("[prewarm]", e.message));
});

app.get("/api/objects/:id", (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj) return void res.status(404).json({ error: "Not found" });
  res.json({ status: obj.status, error: obj.error, manifest: manifest(obj), structureRev: obj.structureRev });
});

app.post("/api/objects/:id/clone", (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  const copy = cloneObject(obj);
  res.json({ manifest: manifest(copy) });
});

app.post("/api/objects/:id/params", async (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  const values = req.body?.values;
  if (!values || typeof values !== "object") return void res.status(400).json({ error: "values required" });
  try {
    const result = await setParams(obj, values as Record<string, unknown>);
    res.json({ ...result, seq: req.body?.seq ?? null });
  } catch (err) {
    console.error("[params]", err);
    res.status(500).json({ error: friendlyError(err) });
  }
});

app.post("/api/objects/:id/material", async (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  const partIds = Array.isArray(req.body?.partIds) ? (req.body.partIds as unknown[]).map(String) : [];
  const color = typeof req.body?.color === "string" ? req.body.color : undefined;
  const finish = typeof req.body?.finish === "string" && (FINISHES as readonly string[]).includes(req.body.finish) ? req.body.finish : undefined;
  try {
    const l = req.body?.look;
    const look = l && typeof l === "object" ? { color: typeof l.color === "string" ? l.color : undefined, material: typeof l.material === "string" ? l.material : undefined } : undefined;
    const parts = await setMaterial(obj, partIds, color, finish, look);
    res.json({ parts, rev: obj.rev });
  } catch (err) {
    console.error("[material]", err);
    res.status(500).json({ error: friendlyError(err) });
  }
});

app.post("/api/objects/:id/panel", async (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  const partIds = Array.isArray(req.body?.partIds) ? (req.body.partIds as unknown[]).map(String).slice(0, 12) : [];
  const out = ndjson(res);
  try {
    await streamPanel(obj, partIds, (line) => out.send(JSON.parse(line)));
  } catch (err) {
    console.error("[panel]", err);
    out.send({ t: "error", message: friendlyError(err) });
  }
  out.end();
});

app.post("/api/objects/:id/remix", async (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  const instruction = typeof req.body?.instruction === "string" ? req.body.instruction.trim().slice(0, 200) : "";
  if (!instruction) return void res.status(400).json({ error: "instruction required" });
  if (!allowGeneration(req)) return void res.status(429).json({ error: "You've made a lot of changes this hour. Try again a bit later." });
  const partIds = Array.isArray(req.body?.partIds) ? (req.body.partIds as unknown[]).map(String).slice(0, 12) : [];
  const out = ndjson(res);
  const from = snapshot(obj);
  try {
    await remix(obj, instruction, partIds, (e) => out.send(e));
    out.send({ type: "snap", from, to: snapshot(obj) });
  } catch (err) {
    console.error("[remix]", err);
    out.send({ type: "error", message: friendlyError(err) });
  }
  out.end();
});

/** Make it real: switch the object's look (Real, Clay, Toon, Low-poly or the plain sketch build). */
app.post("/api/objects/:id/look", async (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  const style = (STYLES as readonly string[]).includes(req.body?.style) ? (req.body.style as Style) : null;
  if (!style) return void res.status(400).json({ error: "Unknown style" });
  const needLook = req.body?.animate === true;
  if (!obj.look && (needLook || style !== "sketch") && !allowGeneration(req)) {
    return void res.status(429).json({ error: "You've made a lot of changes this hour. Try again a bit later." });
  }
  try {
    const from = snapshot(obj);
    const m = await setStyle(obj, style, needLook);
    res.json({ manifest: m, snap: { from, to: snapshot(obj) } });
  } catch (err) {
    console.error("[look]", err);
    res.status(500).json({ error: friendlyError(err) });
  }
});

/** Part edits: delete, hide, show, duplicate, mirror, match (copy a sibling's shape). */
app.post("/api/objects/:id/parts/:pid", async (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  const op = (PART_OPS as readonly string[]).includes(req.body?.op) ? (req.body.op as PartOp) : null;
  if (!op) return void res.status(400).json({ error: "Unknown edit" });
  const from = typeof req.body?.from === "string" ? req.body.from : undefined;
  try {
    res.json(await editPart(obj, req.params.pid, op, from));
  } catch (err) {
    const msg = (err as Error).message;
    console.warn("[part edit]", msg);
    res.status(400).json({ error: /^[A-Z]/.test(msg) && msg.length < 120 ? msg : friendlyError(err) });
  }
});

/** Real: rebuild one part the way the real thing is made (a keyboard lying flat, keys in rows on top). */
app.post("/api/objects/:id/parts/:pid/real", async (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  if (!obj.plan.parts.some((p) => p.id === req.params.pid)) return void res.status(404).json({ error: "That part isn't on this object anymore." });
  if (!allowGeneration(req)) return void res.status(429).json({ error: "You've made a lot of changes this hour. Try again a bit later." });
  const hint = typeof req.body?.hint === "string" ? req.body.hint.trim().slice(0, 80) : "";
  const out = ndjson(res);
  const from = snapshot(obj);
  try {
    await makeReal(obj, req.params.pid, hint || undefined, (e) => out.send(e));
    out.send({ type: "snap", from, to: snapshot(obj) });
  } catch (err) {
    const msg = (err as Error).message;
    console.error("[real]", err);
    out.send({ type: "error", message: /^[A-Z]/.test(msg) && msg.length < 120 ? msg : friendlyError(err) });
  }
  out.end();
});

/** Undo / redo of a structural edit: restore a snapshot. */
app.post("/api/objects/:id/revert", async (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  try {
    res.json({ manifest: await revert(obj, String(req.body?.snap ?? "")) });
  } catch (err) {
    const msg = (err as Error).message;
    console.warn("[revert]", msg);
    res.status(400).json({ error: /^[A-Z]/.test(msg) && msg.length < 120 ? msg : friendlyError(err) });
  }
});

/** Draw on it: new lines in the object's own drawing coordinates become new parts. */
app.post("/api/objects/:id/addon", async (req, res) => {
  const obj = getObject(req.params.id);
  if (!obj || obj.status !== "ready") return void res.status(404).json({ error: "Not found" });
  const list = Array.isArray(req.body?.strokes) ? (req.body.strokes as unknown[]).slice(0, 80) : [];
  const strokes: [number, number][][] = [];
  for (const s of list) {
    if (!Array.isArray(s)) continue;
    const pts = (s as unknown[])
      .slice(0, 3000)
      .filter((p): p is [number, number] => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) < 5 && Math.abs(p[1]) < 5)
      .map(([x, y]) => [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000] as [number, number]);
    if (pts.length > 1) strokes.push(pts);
  }
  if (!strokes.length) return void res.status(400).json({ error: "Draw a few lines first." });
  if (!allowGeneration(req)) return void res.status(429).json({ error: "You've made a lot of changes this hour. Try again a bit later." });
  const out = ndjson(res);
  const from = snapshot(obj);
  try {
    await addDrawn(obj, strokes, (e) => out.send(e));
    out.send({ type: "snap", from, to: snapshot(obj) });
  } catch (err) {
    console.error("[addon]", err);
    out.send({ type: "error", message: friendlyError(err) });
  }
  out.end();
});

app.get("/api/objects/:id/export.:format", async (req, res) => {
  const obj = getObject(req.params.id);
  const format = req.params.format === "blend" ? "blend" : req.params.format === "glb" ? "glb" : null;
  if (!obj || obj.status !== "ready" || !format) return void res.status(404).json({ error: "Not found" });
  try {
    const file = await exportObject(obj, format);
    const name = (obj.plan.title || "sketch").replace(/[^A-Za-z0-9 _-]/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "sketch";
    res.download(file, `${name}.${format}`);
  } catch (err) {
    console.error("[export]", err);
    res.status(500).json({ error: friendlyError(err) });
  }
});

app.post("/api/scenes", (req, res) => {
  const scene = req.body?.scene;
  if (!scene || typeof scene !== "object") return void res.status(400).json({ error: "scene required" });
  const size = JSON.stringify(scene).length;
  if (size > 2_000_000) return void res.status(413).json({ error: "Scene too large" });
  const rec = saveScene(scene);
  res.json({ id: rec.id });
});

app.get("/api/scenes/:id", (req, res) => {
  const rec = loadScene(req.params.id);
  if (!rec) return void res.status(404).json({ error: "Not found" });
  res.json(rec);
});

// ------------------------------------------------------------ static files
app.use(
  "/assets/objects",
  express.static(OBJECTS_DIR, {
    immutable: true,
    maxAge: "365d",
    index: false,
    setHeaders(res, file) {
      if (file.endsWith("object.json") || file.endsWith(".tmp")) res.setHeader("Cache-Control", "no-store");
    },
  }),
);
app.use("/assets/objects", (_req, res) => void res.status(404).end());

const dist = path.join(ROOT, "dist");
if (process.env.NODE_ENV === "production" && fs.existsSync(dist)) {
  const csp = contentSecurityPolicy();
  app.use((_req, res, next) => {
    res.setHeader("Content-Security-Policy", csp);
    next();
  });
  app.use(express.static(dist, { index: false, maxAge: "1h" }));
  // relative to `root`: an absolute path through a hidden folder (an install under ~/.something) is refused by send
  app.get(/^\/(?!api\/|assets\/objects\/).*/, (_req, res) => res.sendFile("index.html", { root: dist }));
}

const server = app.listen(env.port, () => {
  console.log(`[sketchbook] api on http://localhost:${env.port}`);
  blender()
    .ready()
    .then((v) => console.log(`[sketchbook] Blender ${v} ready (${env.blenderWorkers} workers)`))
    .catch((e) => console.error("[sketchbook] Blender failed to start:", e.message));
});
server.requestTimeout = 0;
server.headersTimeout = 65_000;

function shutdown() {
  flushAll();
  shutdownBlender();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
