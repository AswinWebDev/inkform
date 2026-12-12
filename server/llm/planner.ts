/**
 * Sketch -> recipes -> plan, streamed. Each part is compiled and handed to the
 * caller as soon as its recipe is complete in the stream, so Blender builds it
 * while the model is still writing the rest.
 */
import type { ChatCompletionContentPart } from "openai/resources/chat/completions";
import type { Param, Part, Plan, Stroke } from "../../shared/plan.ts";
import type { Recipe } from "../../shared/recipe.ts";
import { env } from "../env.ts";
import { round, simplifyTo, type Pt } from "../../shared/geometry.ts";
import { renderSketch } from "../sketch/raster.ts";
import { compileRecipe, compileRecipes, newBBoxCache } from "../plan/compile.ts";
import { isFigure } from "../plan/figure.ts";
import { normalizePlan } from "../plan/normalize.ts";
import { chatStream, type VeniceParameters } from "./venice.ts";
import { extractJson, parseStreaming } from "./json.ts";
import { plannerUserText, PLANNER_SYSTEM } from "./prompts.ts";

export function strokeSummary(strokes: Stroke[]): string {
  return strokes
    .map((s) => {
      const pts = simplifyTo(s.points as Pt[], 30, 0.012);
      const xs = s.points.map((p) => p[0]);
      const ys = s.points.map((p) => p[1]);
      const first = s.points[0]!;
      const last = s.points[s.points.length - 1]!;
      const closed = Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.08 && s.points.length > 8;
      const bbox = `x ${round(Math.min(...xs), 2)}..${round(Math.max(...xs), 2)}, y ${round(Math.min(...ys), 2)}..${round(Math.max(...ys), 2)}`;
      const poly = pts.map(([x, y]) => `${round(x, 2)},${round(y, 2)}`).join(" ");
      const name = s.label ? ` "${s.label}"` : "";
      const radius = s.width ? ` radius ${round(s.width / 2, 3)}` : "";
      // a figure's torso is built 0.55 times as deep as it is wide: clothes over it need that number
      const depth = s.label === "torso" ? ` depth ${round((Math.max(...xs) - Math.min(...xs)) * 0.55, 3)}` : "";
      return `${s.id}${name}${closed ? " closed" : " open"}${radius}${depth} [${bbox}]: ${poly}`;
    })
    .join("\n");
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
}

export type PlannerEvent =
  | { type: "thinking"; chars: number }
  | { type: "header"; subject: string; title: string; view: Plan["view"]; features: Plan["features"]; ambiguity: Plan["ambiguity"] }
  | { type: "part"; part: Part; params: Param[]; recipe: Recipe; index: number }
  | { type: "done"; plan: Plan; recipes: Recipe[]; warnings: string[]; usage: Usage; model: string; ms: number };

export function sketchImages(strokes: Stroke[]) {
  return {
    clean: renderSketch(strokes, { size: 640 }),
    grid: renderSketch(strokes, { size: 768, annotate: true }),
  };
}

export function imagePart(png: Buffer, mime = "image/png"): ChatCompletionContentPart {
  return { type: "image_url", image_url: { url: `data:${mime};base64,${png.toString("base64")}` } };
}

export interface PlanRequest {
  strokes: Stroke[];
  hint?: string;
  /** a photo of the real thing the outline was picked from */
  photo?: { data: Buffer; mime: string };
  model?: string;
  thinking?: "off" | "low" | "medium" | "high";
  signal?: AbortSignal;
  onEvent: (e: PlannerEvent) => void;
}

async function planWith(model: string, req: PlanRequest): Promise<void> {
  const started = performance.now();
  const { clean, grid } = sketchImages(req.strokes);
  const thinking = req.thinking ?? ((process.env.PLANNER_THINKING as PlanRequest["thinking"]) || "off");
  const venice_parameters: VeniceParameters = thinking === "off" ? { disable_thinking: true } : {};
  const stream = await chatStream(
    {
      model,
      max_tokens: 12000,
      temperature: 0.3,
      ...(thinking === "off" ? {} : { reasoning_effort: thinking }),
      venice_parameters,
      messages: [
        { role: "system", content: PLANNER_SYSTEM },
        {
          role: "user",
          content: [
            imagePart(clean),
            imagePart(grid),
            ...(req.photo ? [imagePart(req.photo.data, req.photo.mime)] : []),
            { type: "text", text: plannerUserText(strokeSummary(req.strokes), req.hint, !!req.photo, isFigure(req.strokes)) },
          ],
        },
      ],
    },
    req.signal,
  );

  let text = "";
  let thinkingChars = 0;
  let headerSent = false;
  let partsSent = 0;
  let usage: Usage = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0 };
  let lastParse = 0;
  const bboxes = newBBoxCache();
  const seen = new Set<string>();

  const flush = (final: boolean) => {
    const obj = final ? (extractJson(text) as Record<string, unknown>) : parseStreaming(text);
    if (!obj) return;
    const hasParts = Array.isArray(obj.parts);
    if (!headerSent && (hasParts || final)) {
      headerSent = true;
      const { plan } = normalizePlan({ ...obj, params: [], parts: [] });
      bboxes.view = plan.view;
      // a figure picked from a photo has nothing to ask about (see compileRecipes)
      const ambiguity = isFigure(req.strokes) ? null : plan.ambiguity;
      req.onEvent({ type: "header", subject: plan.subject, title: plan.title, view: plan.view, features: plan.features, ambiguity });
    }
    if (hasParts) {
      const parts = obj.parts as unknown[];
      const complete = final ? parts.length : parts.length - 1;
      while (partsSent < complete) {
        const out = compileRecipe(parts[partsSent], partsSent, req.strokes, bboxes, () => {});
        if (out && !seen.has(out.part.id)) {
          seen.add(out.part.id);
          req.onEvent({ type: "part", part: out.part, params: out.params, recipe: out.recipe, index: partsSent });
        }
        partsSent++;
      }
    }
  };

  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta as { content?: string | null; reasoning_content?: string | null } | undefined;
    if (delta?.reasoning_content) {
      thinkingChars += delta.reasoning_content.length;
      req.onEvent({ type: "thinking", chars: thinkingChars });
    }
    if (delta?.content) {
      text += delta.content;
      const now = performance.now();
      if (now - lastParse > 100) {
        lastParse = now;
        flush(false);
      }
    }
    if (chunk.usage) {
      const u = chunk.usage as { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
      usage = {
        promptTokens: u.prompt_tokens ?? 0,
        completionTokens: u.completion_tokens ?? 0,
        reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
      };
    }
  }
  if (!text.trim()) throw new Error(`${model} returned no content`);
  flush(true);
  const { plan, recipes, warnings } = compileRecipes(extractJson(text), req.strokes);
  if (plan.parts.length === 0) throw new Error(`${model} produced no usable parts (${warnings.slice(0, 3).join("; ")})`);
  req.onEvent({ type: "done", plan, recipes, warnings, usage, model, ms: Math.round(performance.now() - started) });
}

/**
 * Plans with the configured model and falls back to the fallback model when
 * the first one fails before emitting any part.
 */
export async function planSketch(req: PlanRequest): Promise<void> {
  const primary = req.model ?? env.modelPlanner;
  let emittedPart = false;
  const wrapped: PlanRequest = {
    ...req,
    onEvent: (e) => {
      if (e.type === "part") emittedPart = true;
      req.onEvent(e);
    },
  };
  try {
    await planWith(primary, wrapped);
  } catch (err) {
    if (emittedPart || req.signal?.aborted || primary === env.modelFallback) throw err;
    console.warn(`[planner] ${primary} failed (${(err as Error).message}); falling back to ${env.modelFallback}`);
    await planWith(env.modelFallback, wrapped);
  }
}
