/**
 * Second opinion: a different vision model checks how the planner read the
 * drawing. It never changes the model by itself; if it disagrees, the person
 * gets a one-tap "Did you mean…?" choice that rebuilds with that reading.
 */
import type { Ambiguity } from "../../shared/plan.ts";
import { env } from "../env.ts";
import type { StoredObject } from "../store.ts";
import { extractJson } from "./json.ts";
import { imagePart, sketchImages } from "./planner.ts";
import { chat } from "./venice.ts";

const REVIEW_SYSTEM = `You double-check how a 3D modeling engine read a person's quick hand drawing.
You get the drawing, the same drawing with stroke ids, and the engine's reading: the object and each part
with the strokes it was built from.

Look at the drawing yourself first. If the engine misread the object, or misread one important part
(for example it called a wing a "pod", or a handle a "tail"), reply with a question and two options:
first the engine's reading, second your better reading. Use the person's point of view and plain words.
If the reading is right or the difference would not matter, reply with null.

Reply with JSON only:
{"ambiguity": null}
or
{"ambiguity": {"question": "Is the shape under the body a wing?", "options": [
  {"label": "Belly pod", "description": "a rounded pod under the body"},
  {"label": "Wing", "description": "the shape under the body is a wing sticking out to both sides"}]}}`;

export async function reviewReading(obj: StoredObject, timeoutMs = 14_000): Promise<Ambiguity | null> {
  if (obj.plan.ambiguity) return null; // the planner already asked
  const reading = [
    `Object: ${obj.plan.title} (${obj.plan.subject}), ${obj.plan.view} view.`,
    ...obj.recipes.map((r) => `- ${r.name} (${r.make}${r.role ? `, ${r.role}` : ""}) from strokes ${r.strokes.join(", ") || "none (added)"}`),
  ].join("\n");
  const { clean, grid } = sketchImages(obj.strokes);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await Promise.race([
      chat({
        model: env.modelReviewer,
        max_tokens: 2500,
        temperature: 0.2,
        messages: [
          { role: "system", content: REVIEW_SYSTEM },
          { role: "user", content: [imagePart(clean), imagePart(grid), { type: "text", text: `The engine's reading:\n${reading}` }] },
        ],
      }),
      new Promise<never>((_, reject) => ctrl.signal.addEventListener("abort", () => reject(new Error("review timed out")))),
    ]);
    const raw = extractJson(res.choices[0]?.message?.content ?? "") as { ambiguity?: unknown };
    const a = raw.ambiguity as { question?: unknown; options?: unknown } | null | undefined;
    if (!a || typeof a.question !== "string" || !Array.isArray(a.options) || a.options.length < 2) return null;
    const options = a.options
      .slice(0, 2)
      .map((o) => ({ label: String((o as { label?: unknown }).label ?? "").slice(0, 40), description: String((o as { description?: unknown }).description ?? "").slice(0, 160) }))
      .filter((o) => o.label);
    if (options.length < 2 || options[0]!.label.toLowerCase() === options[1]!.label.toLowerCase()) return null;
    return { question: a.question.slice(0, 120), options };
  } catch (err) {
    console.warn(`[review ${obj.id}] ${(err as Error).message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
