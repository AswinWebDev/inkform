import { Renderer } from "@openuidev/react-lang";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api.ts";
import { library, PanelTarget } from "../openui/components.tsx";
import {
  applyPreset,
  duplicateObject,
  remix,
  removeObject,
  rotateObject,
  scaleObject,
  select,
  toast,
  useStore,
  type SceneObject,
} from "../state/store.ts";
import { Icon, Spinner } from "./Icon.tsx";

interface PanelState {
  text: string;
  streaming: boolean;
  source?: string;
  error?: string;
}

const panelCache = new Map<string, PanelState>();

function usePanel(o: SceneObject | undefined, partIds: string[]): PanelState | null {
  const key = o?.id ? `${o.id}|${o.structure}|${[...partIds].sort().join(",")}` : null;
  const [state, setState] = useState<PanelState | null>(() => (key ? (panelCache.get(key) ?? null) : null));
  useEffect(() => {
    if (!key || !o?.id || o.status !== "ready") {
      setState(null);
      return;
    }
    const cached = panelCache.get(key);
    if (cached && !cached.streaming) {
      setState(cached);
      return;
    }
    const ctrl = new AbortController();
    let text = "";
    setState({ text: "", streaming: true });
    (async () => {
      try {
        for await (const ev of api.panel(o.id!, partIds, ctrl.signal)) {
          if (ev.t === "chunk" && ev.text) {
            text += ev.text;
            setState({ text: stripFence(text), streaming: true });
          } else if (ev.t === "final" && typeof ev.text === "string") {
            const done = { text: ev.text, streaming: false, source: ev.source };
            panelCache.set(key, done);
            setState(done);
          } else if (ev.t === "error") {
            setState({ text, streaming: false, error: ev.message });
          }
        }
      } catch (err) {
        if (!ctrl.signal.aborted) setState({ text, streaming: false, error: (err as Error).message });
      }
    })();
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, o?.status]);
  return state;
}

function stripFence(t: string) {
  return t.replace(/^```[a-z-]*\s*/i, "").replace(/```\s*$/, "");
}

function ObjectTools({ o }: { o: SceneObject }) {
  const readOnly = useStore((s) => s.readOnly);
  if (readOnly) return null;
  return (
    <div className="obj-tools" role="toolbar" aria-label="Object tools">
      <button type="button" className="tool" onClick={() => rotateObject(o.key, -45)} title="Rotate left">
        <Icon name="rotl" />
      </button>
      <button type="button" className="tool" onClick={() => rotateObject(o.key, 45)} title="Rotate right">
        <Icon name="rotr" />
      </button>
      <button type="button" className="tool" onClick={() => scaleObject(o.key, 1.15)} title="Bigger">
        <Icon name="grow" />
      </button>
      <button type="button" className="tool" onClick={() => scaleObject(o.key, 1 / 1.15)} title="Smaller">
        <Icon name="shrink" />
      </button>
      <button type="button" className="tool" onClick={() => void duplicateObject(o.key)} title="Duplicate (D)">
        <Icon name="copy" />
      </button>
      <a className="tool" href={o.id ? `/api/objects/${o.id}/export.glb` : undefined} title="Download .glb" download>
        <Icon name="download" />
      </a>
      <a className="tool" href={o.id ? `/api/objects/${o.id}/export.blend` : undefined} title="Open in Blender (.blend)" download>
        <Icon name="blender" />
      </a>
      <button type="button" className="tool danger" onClick={() => removeObject(o.key)} title="Delete (⌫)">
        <Icon name="trash" />
      </button>
    </div>
  );
}

export function Inspector() {
  const selection = useStore((s) => s.selection);
  const o = useStore((s) => s.objects.find((x) => x.key === selection?.key));
  const partIds = useMemo(() => selection?.partIds ?? [], [selection]);
  const panel = usePanel(o, partIds);
  const remixing = o?.remixing;

  if (!selection || !o) {
    return (
      <aside className="inspector empty" aria-label="Inspector">
        <div className="hint-card">
          <div className="hint-icon">
            <Icon name="hand" size={26} />
          </div>
          <div className="hint-text">
            <h2>Tap any part</h2>
            <p>Its controls are composed for that exact part. Drag an object to place it, drag the background to look around.</p>
          </div>
        </div>
      </aside>
    );
  }

  const names = partIds.map((id) => o.parts.find((p) => p.id === id)?.name ?? id);
  return (
    <aside className="inspector" aria-label="Inspector">
      <nav className="crumbs">
        <button type="button" className={partIds.length === 0 ? "on" : ""} onClick={() => select(o.key, [])}>
          {o.title || "Object"}
        </button>
        {names.length ? (
          <>
            <span className="sep">›</span>
            <span className="on">{names.join(" + ")}</span>
          </>
        ) : null}
      </nav>
      <ObjectTools o={o} />
      {remixing ? (
        <div className="remix-banner">
          <Spinner /> <span>{remixing}</span>
        </div>
      ) : null}
      <PanelTarget.Provider value={{ objKey: o.key, partIds }}>
        {!panel || (panel.streaming && !panel.text) ? (
          <div className="panel-skeleton" aria-busy="true">
            <div className="sk sk-title" />
            <div className="sk sk-line" />
            <div className="sk sk-slider" />
            <div className="sk sk-slider" />
            <div className="sk sk-swatches" />
            <p className="sk-caption">
              <Spinner size={12} /> Composing controls for {names.join(" + ") || o.title}…
            </p>
          </div>
        ) : (
          <div className="panel-host">
            <Renderer
              library={library}
              response={panel.text}
              isStreaming={panel.streaming}
              onAction={(event) => {
                if (event.type === "SetParams") applyPreset(o.key, (event.params as { values: Record<string, number> }).values ?? {});
                else if (event.type === "Remix") void remix(o.key, String((event.params as { instruction: string }).instruction ?? event.humanFriendlyMessage), partIds);
                else if (event.type === "Select") {
                  const id = String((event.params as { part: string }).part ?? "");
                  if (o.parts.some((p) => p.id === id)) select(o.key, [id]);
                  else toast("That part isn't on this object anymore.");
                }
              }}
              onError={(errors) => {
                const real = errors.filter((e) => e.severity !== "warning");
                if (real.length && !panel.streaming) console.warn("[openui]", real);
              }}
            />
            <p className="panel-credit">
              <Icon name="sparkle" size={12} />
              {panel.source === "fallback" ? "Standard controls for this part" : "Controls composed with OpenUI for this part"}
            </p>
          </div>
        )}
      </PanelTarget.Provider>
    </aside>
  );
}
