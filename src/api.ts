import type { ObjectManifest, PartManifest } from "../shared/plan.ts";

export type ParamInfo = ObjectManifest["params"][number];

export type GenerateEvent =
  | { type: "object"; id: string }
  | { type: "status"; stage: "reading" | "thinking" | "building" | "ready"; message: string }
  | {
      type: "interpretation";
      title: string;
      subject: string;
      view: string;
      features: ObjectManifest["features"];
      ambiguity: ObjectManifest["ambiguity"];
    }
  | { type: "part"; part: PartManifest; params: ParamInfo[]; values: Record<string, number> }
  | { type: "manifest"; manifest: ObjectManifest; stats: Record<string, number | string> }
  | { type: "ambiguity"; ambiguity: NonNullable<ObjectManifest["ambiguity"]> }
  | { type: "remove"; ids: string[] }
  | { type: "reinterpret"; what: string; part?: string }
  | { type: "done"; summary: string; manifest: ObjectManifest }
  | { type: "snap"; from: string; to: string }
  | { type: "error"; message: string };

export interface Snap {
  from: string;
  to: string;
}

async function errorText(res: Response): Promise<string> {
  try {
    const j = await res.json();
    return j.error ?? `Request failed (${res.status})`;
  } catch {
    return `Request failed (${res.status})`;
  }
}

/** POSTs JSON and yields NDJSON events as they arrive. */
export async function* streamEvents<T = GenerateEvent>(url: string, body: unknown, signal?: AbortSignal): AsyncGenerator<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(await errorText(res));
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield JSON.parse(line) as T;
    }
  }
  if (buf.trim()) yield JSON.parse(buf) as T;
}

export async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as T;
}

export async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as T;
}

export interface ParamResponse {
  rev: number;
  values: Record<string, number>;
  parts: PartManifest[];
  seq: number | null;
}

export const api = {
  generate: (strokes: { id: string; points: number[][]; label?: string; width?: number }[], hint?: string, photo?: string, signal?: AbortSignal) =>
    streamEvents("/api/objects", { strokes, hint, ...(photo ? { photo } : {}) }, signal),
  object: (id: string) => getJson<{ status: string; error?: string; manifest: ObjectManifest; structureRev: number }>(`/api/objects/${id}`),
  params: (id: string, values: Record<string, number>, seq: number) => postJson<ParamResponse>(`/api/objects/${id}/params`, { values, seq }),
  /** `look`: the exact look colour and material to restore (undo) */
  material: (id: string, partIds: string[], color?: string, finish?: string, look?: { color: string; material: string }) =>
    postJson<{ parts: PartManifest[]; rev: number }>(`/api/objects/${id}/material`, { partIds, color, finish, ...(look ? { look } : {}) }),
  panel: (id: string, partIds: string[], signal?: AbortSignal) =>
    streamEvents<{ t: "chunk" | "final" | "error"; text?: string; source?: string; params?: string[]; message?: string }>(
      `/api/objects/${id}/panel`,
      { partIds },
      signal,
    ),
  remix: (id: string, instruction: string, partIds: string[]) => streamEvents(`/api/objects/${id}/remix`, { instruction, partIds }),
  /** rebuild one part the way the real thing is made ("it's a keyboard" is optional) */
  real: (id: string, partId: string, hint?: string) => streamEvents(`/api/objects/${id}/parts/${encodeURIComponent(partId)}/real`, { hint }),
  addon: (id: string, strokes: [number, number][][]) => streamEvents(`/api/objects/${id}/addon`, { strokes }),
  look: (id: string, style: string, animate: boolean) => postJson<{ manifest: ObjectManifest; snap: Snap }>(`/api/objects/${id}/look`, { style, animate }),
  partEdit: (id: string, partId: string, op: string, from?: string) =>
    postJson<{ manifest: ObjectManifest; snap: Snap; select: string | null }>(`/api/objects/${id}/parts/${encodeURIComponent(partId)}`, { op, from }),
  revert: (id: string, snap: string) => postJson<{ manifest: ObjectManifest }>(`/api/objects/${id}/revert`, { snap }),
  clone: (id: string) => postJson<{ manifest: ObjectManifest }>(`/api/objects/${id}/clone`, {}),
  saveScene: (scene: unknown) => postJson<{ id: string }>("/api/scenes", { scene }),
  loadScene: (id: string) => getJson<{ id: string; createdAt: number; scene: unknown }>(`/api/scenes/${id}`),
};
