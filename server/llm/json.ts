import { Allow, parse as parsePartial } from "partial-json";

/** Pulls the JSON object out of a model reply (handles ```json fences and stray prose). */
export function extractJson(text: string): unknown {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1]! : cleaned;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in model reply");
  const slice = body.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch {
    // tolerate trailing commas and truncated tails
    return parsePartial(slice.replace(/,\s*([}\]])/g, "$1"), Allow.ALL);
  }
}

/** Best-effort parse of a JSON object that is still streaming in. */
export function parseStreaming(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/<think>[\s\S]*?(<\/think>|$)/g, "");
  const start = cleaned.indexOf("{");
  if (start < 0) return null;
  try {
    const v = parsePartial(cleaned.slice(start).replace(/```\s*$/, ""), Allow.ALL);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
