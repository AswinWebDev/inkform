/**
 * OpenUI panels: for the selected part(s), the model composes a control panel
 * in OpenUI Lang from our component library. The browser renders it with the
 * official OpenUI renderer.
 *
 * Output protocol (NDJSON): {"t":"chunk","text":...}* then {"t":"final","text":...,"source":...}
 * The final program is validated against the selection's real parameters; if
 * the model's program is unusable it is replaced by a deterministic one, so a
 * selection never ends up with dead or missing controls.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createParser, type ElementNode } from "@openuidev/react-lang";
import { buildLibrary, FINISH_IDS, PANEL_PROMPT_OPTIONS, type RendererMap } from "../../shared/openui-library.ts";
import type { Param } from "../../shared/plan.ts";
import { env } from "../env.ts";
import { paramUsage } from "../plan/resolve.ts";
import { objectDir, type StoredObject } from "../store.ts";
import { repairPanel } from "./panel-repair.ts";
import { chatStream } from "./venice.ts";

const nullRenderers = new Proxy({}, { get: () => () => null }) as RendererMap;
const library = buildLibrary(nullRenderers);
let systemPrompt: string | null = null;
function prompt() {
  if (!systemPrompt) systemPrompt = library.prompt(PANEL_PROMPT_OPTIONS);
  return systemPrompt;
}
const parser = createParser(library.toJSONSchema(), "Panel");

/** Bump when the panel prompt changes, so cached panels are composed again. */
const PANEL_VERSION = 3;
const memo = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();

function selectionKey(obj: StoredObject, partIds: string[]) {
  const ids = [...new Set(partIds)].sort().join(",") || "*";
  return crypto.createHash("sha1").update(`${PANEL_VERSION}|${obj.id}|${obj.structureRev}|${ids}`).digest("base64url").slice(0, 16);
}

export interface Capabilities {
  title: string;
  partIds: string[];
  params: (Param & { affects: string[] })[];
  otherParts: { id: string; name: string }[];
  features: string[];
}

export function capabilities(obj: StoredObject, partIds: string[]): Capabilities {
  const usage = paramUsage(obj.plan);
  const ids = partIds.filter((id) => obj.plan.parts.some((p) => p.id === id));
  const whole = ids.length === 0;
  const selected = new Set(ids);
  const params = obj.plan.params
    .filter((p) => {
      const affects = usage.affects.get(p.id);
      if (!affects) return false;
      if (/__u(x|y|z|rx|ry|rz|s)$/.test(p.id)) return false; // the move / rotate / scale gizmo's own controls
      if (whole) return true;
      // controls that belong to the selected parts (a parent's controls move its children too,
      // but they are offered on the parent)
      return [...selected].some((id) => p.id.startsWith(`${id}__`)) || [...affects].some((a) => selected.has(a) && !p.id.includes("__"));
    })
    .map((p) => ({ ...p, value: obj.values[p.id] ?? p.value, affects: [...(usage.affects.get(p.id) ?? [])] }));
  const features = obj.plan.features.filter((f) => whole || f.parts.some((id) => selected.has(id))).map((f) => f.text);
  const names = ids.map((id) => obj.plan.parts.find((p) => p.id === id)!.name);
  return {
    title: whole ? obj.plan.title : names.join(" + "),
    partIds: ids,
    params: whole ? params.slice(0, 10) : params,
    otherParts: obj.plan.parts.filter((p) => !selected.has(p.id)).map((p) => ({ id: p.id, name: p.name })),
    features,
  };
}

function contextText(obj: StoredObject, caps: Capabilities): string {
  const lines: string[] = [];
  lines.push(`Object: "${obj.plan.title}" (${obj.plan.subject}), drawn in ${obj.plan.view} view and built in Blender from the person's strokes.`);
  if (caps.partIds.length === 0) {
    lines.push("Selection: the WHOLE object. Skip Paint and Finish; offer the main shape controls, presets and ideas for the whole object.");
  } else {
    for (const id of caps.partIds) {
      const part = obj.plan.parts.find((p) => p.id === id)!;
      const recipe = obj.recipes.find((r) => r.id === id);
      lines.push(
        `Selected part: ${part.name} (id ${id})${part.role ? ` — ${part.role}` : ""}. Built as ${recipe?.make ?? "custom"}${part.mirror ? ", mirrored pair" : ""}${part.on ? `, attached to ${part.on}` : ""}. Current paint ${part.color}, finish ${part.finish}.`,
      );
    }
  }
  lines.push(caps.features.length ? `Drawn features on this selection: ${caps.features.map((f) => `"${f}"`).join(", ")}` : "Drawn features on this selection: none");
  lines.push("Parameters you can bind (id — kind, range, current — label):");
  if (caps.params.length === 0) lines.push("- none");
  for (const p of caps.params) {
    lines.push(`- ${p.id} — ${p.kind}, ${p.min}..${p.max}, now ${Math.round(p.value * 100) / 100} — "${p.label}"${p.affects.length > 1 ? ` (also moves ${p.affects.filter((a) => !p.id.startsWith(a + "__")).join(", ")})` : ""}`);
  }
  if (caps.otherParts.length) lines.push(`Other parts you may @Select: ${caps.otherParts.map((p) => `${p.id} (${p.name})`).join(", ")}`);
  lines.push("Write the panel now.");
  return lines.join("\n");
}

function stripFences(text: string): string {
  const fence = text.match(/```(?:openui|openui-lang|text)?\s*([\s\S]*?)(```|$)/);
  return (fence ? fence[1]! : text).replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

function walk(node: unknown, visit: (n: ElementNode) => void) {
  if (Array.isArray(node)) return node.forEach((n) => walk(n, visit));
  if (node && typeof node === "object" && (node as ElementNode).type === "element") {
    const el = node as ElementNode;
    visit(el);
    for (const v of Object.values(el.props ?? {})) walk(v, visit);
  }
}

export interface PanelCheck {
  ok: boolean;
  bound: number;
  problems: string[];
}

/** Validates a program against the parser and the selection's real parameters. */
export function checkPanel(text: string, caps: Capabilities): PanelCheck {
  const problems: string[] = [];
  let bound = 0;
  let result;
  try {
    result = parser.parse(text);
  } catch (e) {
    return { ok: false, bound: 0, problems: [`parse failed: ${(e as Error).message}`] };
  }
  if (!result.root || result.root.typeName !== "Panel") problems.push("no Panel root");
  for (const err of result.meta.errors) problems.push(`${err.statementId ?? ""} ${err.message}`.trim());
  const known = new Map(caps.params.map((p) => [p.id, p]));
  walk(result.root, (el) => {
    if (["Slider", "Angle", "Stepper", "Toggle"].includes(el.typeName)) {
      const id = String(el.props.param ?? "");
      if (known.has(id)) bound++;
      else problems.push(`unknown parameter ${id}`);
    }
  });
  const hardFail = !result.root || result.root.typeName !== "Panel" || (caps.params.length > 0 && bound === 0);
  return { ok: !hardFail, bound, problems };
}

const q = (s: string) => JSON.stringify(s);

/** Deterministic panel used when the model's program can't be used. */
export function fallbackPanel(obj: StoredObject, caps: Capabilities): string {
  const part = caps.partIds.length ? obj.plan.parts.find((p) => p.id === caps.partIds[0]) : undefined;
  const lines: string[] = [];
  const blocks: string[] = [];
  if (caps.features[0]) {
    blocks.push("drawn");
    lines.push(`drawn = Drawn(${q(caps.features[0])})`);
  }
  const controls = caps.params.slice(0, 6).map((p, i) => {
    const comp = p.kind === "angle" ? "Angle" : p.kind === "count" ? "Stepper" : p.kind === "toggle" ? "Toggle" : "Slider";
    lines.push(`c${i} = ${comp}(${q(p.id)}, ${q(p.label)})`);
    return `c${i}`;
  });
  if (controls.length) {
    blocks.push("shape");
    lines.push(`shape = Section("Shape", [${controls.join(", ")}])`);
  }
  if (part) {
    const palette = [part.color, "#e4572e", "#f3a712", "#29335c", "#669bbc", "#f2efe6"].filter((c, i, a) => a.indexOf(c) === i).slice(0, 6);
    lines.push(`paint = Paint("Paint", [${palette.map((c) => `Swatch(${q(c)}, ${q(c === part.color ? "Current" : "")})`).join(", ")}])`);
    const finishes = [part.finish, "glossy", "matte", "metal"].filter((f, i, a) => a.indexOf(f) === i && (FINISH_IDS as readonly string[]).includes(f)).slice(0, 4);
    lines.push(`finish = Finish("Finish", [${finishes.map(q).join(", ")}])`);
    lines.push(`look = Section("Look", [paint, finish])`);
    blocks.push("look");
  }
  const sizeParam = caps.params.find((p) => p.kind === "factor");
  const chips: string[] = [];
  // a fill's one control is how full it is (server/plan/fill.ts): "Bigger" would mean nothing there
  if (sizeParam?.id.endsWith("__fill")) chips.push(`Chip("Fill to the top", @SetParams({${sizeParam.id}: ${sizeParam.max}}))`);
  else if (sizeParam) chips.push(`Chip("Bigger", @SetParams({${sizeParam.id}: ${Math.min(sizeParam.max, 1.5)}}))`);
  const other = caps.otherParts[0];
  if (other) chips.push(`Chip(${q(`Edit ${other.name.toLowerCase()}`)}, @Select(${q(other.id)}))`);
  if (chips.length) {
    lines.push(`chips = Chips("One tap", [${chips.join(", ")}])`);
    blocks.push("chips");
  }
  const subtitle = part?.role ? part.role : caps.partIds.length ? "Built from your drawing" : obj.plan.subject;
  return [`root = Panel(${q(caps.title)}, ${q(subtitle.slice(0, 60))}, [${blocks.join(", ")}])`, ...lines].join("\n");
}

async function generatePanel(obj: StoredObject, caps: Capabilities, onChunk: (t: string) => void): Promise<{ text: string; source: string }> {
  let text = "";
  try {
    const stream = await chatStream({
      model: env.modelUi,
      max_tokens: 2500,
      temperature: 0.5,
      venice_parameters: { disable_thinking: true },
      messages: [
        { role: "system", content: prompt() },
        { role: "user", content: contextText(obj, caps) },
      ],
    });
    for await (const chunk of stream) {
      const d = chunk.choices[0]?.delta?.content;
      if (d) {
        text += d;
        onChunk(d);
      }
    }
  } catch (err) {
    console.warn(`[panel] ${env.modelUi} failed: ${(err as Error).message}`);
  }
  const program = repairPanel(stripFences(text), new Map(obj.plan.parts.map((p) => [p.id, p.name])));
  const check = checkPanel(program, caps);
  if (check.ok) {
    if (check.problems.length) console.warn(`[panel ${obj.id}] minor issues: ${check.problems.slice(0, 4).join("; ")}`);
    return { text: program, source: env.modelUi };
  }
  console.warn(`[panel ${obj.id}] unusable program (${check.problems.slice(0, 4).join("; ")}); using fallback`);
  return { text: fallbackPanel(obj, caps), source: "fallback" };
}

function cacheFile(obj: StoredObject, key: string) {
  return path.join(objectDir(obj.id), "panels", `${key}.oui`);
}

/** Streams the panel for a selection as NDJSON lines through `write`. */
export async function streamPanel(obj: StoredObject, partIds: string[], write: (line: string) => void): Promise<void> {
  const caps = capabilities(obj, partIds);
  const key = selectionKey(obj, caps.partIds);
  const send = (o: unknown) => write(JSON.stringify(o) + "\n");
  const cached = memo.get(key) ?? (fs.existsSync(cacheFile(obj, key)) ? fs.readFileSync(cacheFile(obj, key), "utf8") : null);
  if (cached) {
    memo.set(key, cached);
    send({ t: "final", text: cached, source: "cache", params: caps.params.map((p) => p.id) });
    return;
  }
  let job = inflight.get(key);
  let streamedHere = false;
  if (!job) {
    streamedHere = true;
    job = generatePanel(obj, caps, (t) => send({ t: "chunk", text: t })).then(({ text, source }) => {
      memo.set(key, text);
      try {
        fs.mkdirSync(path.dirname(cacheFile(obj, key)), { recursive: true });
        fs.writeFileSync(cacheFile(obj, key), text);
      } catch {}
      lastSource.set(key, source);
      return text;
    });
    inflight.set(key, job);
    job.finally(() => inflight.delete(key)).catch(() => {});
  }
  const text = await job;
  send({ t: "final", text, source: lastSource.get(key) ?? (streamedHere ? env.modelUi : "shared"), params: caps.params.map((p) => p.id) });
}

const lastSource = new Map<string, string>();

/** Generates panels for the main parts in the background so first taps are instant. */
export async function prewarmPanels(obj: StoredObject, limit = 8, concurrency = 4): Promise<void> {
  const ids = obj.plan.parts.slice(0, limit).map((p) => p.id);
  let i = 0;
  const worker = async () => {
    while (i < ids.length) {
      const id = ids[i++]!;
      try {
        await streamPanel(obj, [id], () => {});
      } catch (e) {
        console.warn("[prewarm]", (e as Error).message);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
}

export function invalidatePanels(objId: string) {
  // structureRev is part of the key; old entries simply stop being used
  for (const k of memo.keys()) if (k.startsWith(objId)) memo.delete(k);
}
