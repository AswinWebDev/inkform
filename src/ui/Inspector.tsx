import { Renderer } from "@openuidev/react-lang";
import { useEffect, useMemo, useRef, useState } from "react";
import { familyName } from "../../shared/links.ts";
import { api } from "../api.ts";
import { effectivePartMotion, MOTIONS, OBJECT_MOTION_LABELS, OBJECT_MOTIONS, PART_MOTION_LABELS, STYLES, STYLE_LABELS } from "../../shared/look.ts";
import { library, PanelTarget } from "../openui/components.tsx";
import {
  applyPreset,
  clearSelection,
  dismissHint,
  duplicateObject,
  editPart,
  makeReal,
  openDraw,
  remix,
  removeObject,
  rotateObject,
  scaleObject,
  select,
  setAnimate,
  setMotionSpeed,
  setObjectMotion,
  setGizmo,
  setPartMotion,
  setStyle,
  toast,
  useStore,
  type SceneObject,
} from "../state/store.ts";
import { Icon, Spinner } from "./Icon.tsx";
import { ScrollRow } from "./ScrollRow.tsx";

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

/** Tools for the selected part(s): they act on the part, never on the whole object. */
function PartTools({ o, partIds }: { o: SceneObject; partIds: string[] }) {
  const readOnly = useStore((s) => s.readOnly);
  const [matching, setMatching] = useState(false);
  const [realOpen, setRealOpen] = useState(false);
  const [realWhat, setRealWhat] = useState("");
  const gizmo = useStore((s) => s.gizmo);
  const ref = useRef<HTMLDivElement>(null);
  const realRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!realOpen) return;
    const close = (e: PointerEvent) => {
      if (!realRef.current?.contains(e.target as Node)) setRealOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [realOpen]);
  useEffect(() => {
    setRealOpen(false);
    setRealWhat("");
  }, [partIds[0]]);
  useEffect(() => {
    if (!matching) return;
    const close = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setMatching(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [matching]);
  if (readOnly) return null;
  const id = partIds[0]!;
  const part = o.parts.find((p) => p.id === id);
  if (!part) return null;
  const busy = !!o.remixing;
  const fam = familyName(part.name);
  // a fill (coffee in a mug) is shaped from its container and moves with it
  const host = part.xf?.follow ? o.parts.find((p) => p.id === part.on) : undefined;
  const gizmoBtn = (mode: "translate" | "rotate" | "scale", icon: string, label: string, title: string) => (
    <button type="button" className={`tool ${gizmo === mode ? "on" : ""}`} disabled={busy} onClick={() => void setGizmo(o.key, id, gizmo === mode ? null : mode)} title={title} aria-pressed={gizmo === mode}>
      <Icon name={icon} />
      <span className="label">{label}</span>
    </button>
  );
  // parts to copy a shape from: same kind first (the other legs), then the rest
  const sources = o.parts
    .filter((p) => p.id !== id)
    .sort((a, b) => Number(familyName(b.name) === fam) - Number(familyName(a.name) === fam))
    .slice(0, 10);
  return (
    <div className="obj-tools part-tools" role="toolbar" aria-label="Part tools">
      {host ? (
        <p className="gizmo-hint" role="note">
          Fills the {host.name.toLowerCase()}: it moves and sizes with it. Set how full it is in the panel.
        </p>
      ) : (
        <div className="gizmo-modes">
          {gizmoBtn("translate", "move", "Move", "Drag the part to move it, or an arrow to keep to one direction (G)")}
          {gizmoBtn("rotate", "rotr", "Turn", "Drag the rings to turn this part (R)")}
          {gizmoBtn("scale", "grow", "Size", "Drag to resize this part (S)")}
        </div>
      )}
      {gizmo && !host ? (
        <p className="gizmo-hint" role="status">
          {gizmo === "translate"
            ? "Drag the part to move it, or an arrow to move only that way. Arrow keys nudge it (Shift: more, Alt+↑↓: depth). Esc when done."
            : gizmo === "rotate"
              ? "Drag a ring to turn the part. Esc when done."
              : "Drag a handle to resize the part. Esc when done."}
        </p>
      ) : null}
      <div className="menu-wrap" ref={realRef}>
        <button
          type="button"
          className={`tool ${realOpen ? "on" : ""}`}
          disabled={busy}
          onClick={() => setRealOpen(!realOpen)}
          title={`Not happy with it? Rebuild the ${part.name.toLowerCase()} the way the real thing is made`}
        >
          <Icon name="wand" />
          <span className="label">Real shape</span>
        </button>
        {realOpen ? (
          <form
            className="menu real-menu"
            onSubmit={(e) => {
              e.preventDefault();
              setRealOpen(false);
              void makeReal(o.key, id, realWhat);
            }}
          >
            <p className="menu-title">Rebuild like the real thing</p>
            <p className="real-note">
              Looks up how a real {(realWhat.trim() || part.name).toLowerCase()} is shaped, sized and placed, then rebuilds it where you drew it. Pieces drawn on it (keys, buttons) are rebuilt with it. ⌘Z undoes it.
            </p>
            <input
              className="real-input"
              value={realWhat}
              onChange={(e) => setRealWhat(e.target.value)}
              placeholder={`It's a… (default: ${part.name.toLowerCase()})`}
              maxLength={80}
              aria-label="What this part really is"
              autoFocus
            />
            <button type="submit" className="real-go">
              <Icon name="wand" /> Make it a real {(realWhat.trim() || part.name).toLowerCase()}
            </button>
          </form>
        ) : null}
      </div>
      <button type="button" className="tool" disabled={busy} onClick={() => void editPart(o.key, id, part.visible ? "hide" : "show")} title={part.visible ? "Hide this part" : "Show this part"}>
        <Icon name={part.visible ? "eyeoff" : "eye"} />
      </button>
      {host ? null : (
        <>
          <button type="button" className="tool" disabled={busy} onClick={() => void editPart(o.key, id, "duplicate")} title="Duplicate this part">
            <Icon name="copy" />
          </button>
          <button type="button" className="tool" disabled={busy} onClick={() => void editPart(o.key, id, "mirror")} title={part.mirror ? "Remove the mirrored copy" : "Mirror to the other side"}>
            <Icon name="mirror" />
          </button>
        </>
      )}
      <div className="menu-wrap" ref={ref}>
        <button type="button" className={`tool ${matching ? "on" : ""}`} disabled={busy || !sources.length} onClick={() => setMatching(!matching)} title="Make this part the same shape as another part">
          <Icon name="match" />
          <span className="label">Match</span>
        </button>
        {matching ? (
          <div className="menu match-menu" role="menu">
            <p className="menu-title">Copy the shape of…</p>
            {sources.map((p) => (
              <button
                key={p.id}
                type="button"
                role="menuitem"
                className="menu-item"
                onClick={() => {
                  setMatching(false);
                  void editPart(o.key, id, "match", p.id);
                }}
              >
                <strong>{p.name}</strong>
                {familyName(p.name) === fam ? <span>same kind</span> : null}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <button type="button" className="tool danger part-delete" disabled={busy || o.parts.length <= 1} onClick={() => void editPart(o.key, id, "delete")} title="Delete this part (⌫)">
        <Icon name="trash" />
        <span className="label">Delete part</span>
      </button>
    </div>
  );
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
      <button type="button" className="tool danger" onClick={() => removeObject(o.key)} title="Delete the whole object (⌫)">
        <Icon name="trash" />
      </button>
    </div>
  );
}

/** Make it real: the object's look (Sketch, Real, Clay, Toon, Low-poly) and its motion. */
function LookBar({ o }: { o: SceneObject }) {
  const readOnly = useStore((s) => s.readOnly);
  if (readOnly) return null;
  const style = o.style ?? "sketch";
  const busy = !!o.styling;
  return (
    <div className="look-bar">
      {style === "sketch" && !busy ? (
        <button type="button" className="primary small make-real" onClick={() => void setStyle(o.key, "real")} title="Real materials, leaves, bark and bevels, built in Blender">
          <Icon name="wand" size={16} /> Make it real
        </button>
      ) : null}
      <div className="look-row">
        <ScrollRow className="look-styles" role="radiogroup" aria-label="Look" active={style}>
          {STYLES.map((st) => (
            <button
              key={st}
              type="button"
              role="radio"
              aria-checked={style === st}
              className={`${style === st ? "on" : ""}${o.styling === st ? " busy" : ""}`}
              disabled={busy}
              onClick={() => void setStyle(o.key, st)}
            >
              {o.styling === st ? <Spinner size={11} /> : null}
              {STYLE_LABELS[st]}
            </button>
          ))}
        </ScrollRow>
        <button
          type="button"
          className={`tool animate${o.animate ? " on" : ""}`}
          disabled={busy}
          onClick={() => void setAnimate(o.key, !o.animate)}
          aria-pressed={!!o.animate}
          title={o.animate ? "Stop the motion" : "Bring it to life: wheels spin, leaves sway, planes fly"}
        >
          <Icon name={o.animate ? "pause" : "play"} size={15} />
          <span className="label">{o.animate ? "Stop" : "Animate"}</span>
        </button>
      </div>
    </div>
  );
}

/** Every part of the object: tap to select, hide or delete. */
function PartsList({ o }: { o: SceneObject }) {
  const readOnly = useStore((s) => s.readOnly);
  const [open, setOpen] = useState(false);
  if (readOnly) return null;
  const busy = !!o.remixing;
  return (
    <div className={`parts-list${open ? " open" : ""}`}>
      <button type="button" className="parts-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name={open ? "chevd" : "chevr"} size={14} /> Parts <span className="parts-count">{o.parts.length}</span>
      </button>
      {open ? (
        <ul>
          {o.parts.map((p) => (
            <li key={p.id} className={p.visible ? "" : "hidden"}>
              <span className="parts-dot" style={{ background: p.color }} />
              <button type="button" className="parts-name" onClick={() => select(o.key, [p.id])} title={`Edit ${p.name.toLowerCase()}`}>
                {p.name}
              </button>
              <button type="button" className="tool" disabled={busy} onClick={() => void editPart(o.key, p.id, p.visible ? "hide" : "show")} title={p.visible ? "Hide" : "Show"} aria-label={p.visible ? `Hide ${p.name}` : `Show ${p.name}`}>
                <Icon name={p.visible ? "eye" : "eyeoff"} size={15} />
              </button>
              <button type="button" className="tool danger" disabled={busy || o.parts.length <= 1} onClick={() => void editPart(o.key, p.id, "delete")} title="Delete" aria-label={`Delete ${p.name}`}>
                <Icon name="trash" size={15} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** How the whole object moves: the AI's pick (Auto) or the person's. */
function ObjectMotionBar({ o }: { o: SceneObject }) {
  const readOnly = useStore((s) => s.readOnly);
  if (readOnly) return null;
  const chosen = o.motion?.object;
  const auto = o.look?.motion;
  const speed = o.motion?.speed ?? 1;
  return (
    <div className="motion-bar">
      <span className="motion-label">Motion</span>
      <ScrollRow className="motion-chips" role="radiogroup" aria-label="How the object moves" active={chosen ?? "auto"}>
        <button type="button" role="radio" aria-checked={!chosen} className={!chosen ? "on" : ""} onClick={() => void setObjectMotion(o.key, "auto")} title="Let the AI pick">
          Auto{!chosen && auto ? ` · ${OBJECT_MOTION_LABELS[auto]}` : ""}
        </button>
        {OBJECT_MOTIONS.map((m) => (
          <button key={m} type="button" role="radio" aria-checked={chosen === m} className={chosen === m ? "on" : ""} onClick={() => void setObjectMotion(o.key, m)}>
            {OBJECT_MOTION_LABELS[m]}
          </button>
        ))}
      </ScrollRow>
      <label className="motion-speed" title="Speed">
        <span>Speed</span>
        <input type="range" min={0.25} max={3} step={0.05} value={speed} onChange={(e) => setMotionSpeed(o.key, Number(e.target.value))} aria-label="Animation speed" />
        <span className="motion-value">{speed.toFixed(1)}×</span>
      </label>
    </div>
  );
}

/** How one part moves: spin, sway, flap… around which axis. */
function PartMotionBar({ o, partId }: { o: SceneObject; partId: string }) {
  const readOnly = useStore((s) => s.readOnly);
  if (readOnly) return null;
  const choice = o.motion?.parts?.[partId];
  const m = effectivePartMotion(o.look?.parts[partId], o.motion, partId);
  const chosenKind = choice?.kind;
  const hasAxis = ["spin", "sway", "flap", "wag"].includes(m.kind);
  return (
    <div className="motion-bar">
      <span className="motion-label">Motion</span>
      <ScrollRow className="motion-chips" role="radiogroup" aria-label="How this part moves" active={`${partId}:${chosenKind ?? "auto"}`}>
        <button type="button" role="radio" aria-checked={!chosenKind} className={!chosenKind ? "on" : ""} onClick={() => void setPartMotion(o.key, partId, "auto")} title="Let the AI pick">
          Auto{!chosenKind && o.look ? ` · ${PART_MOTION_LABELS[m.kind]}` : ""}
        </button>
        {MOTIONS.map((k) => (
          <button key={k} type="button" role="radio" aria-checked={chosenKind === k} className={chosenKind === k ? "on" : ""} onClick={() => void setPartMotion(o.key, partId, { kind: k })}>
            {PART_MOTION_LABELS[k]}
          </button>
        ))}
      </ScrollRow>
      {hasAxis ? (
        <div className="motion-axis" role="radiogroup" aria-label="Axis">
          <span>Axis</span>
          {(["x", "y", "z"] as const).map((a) => (
            <button key={a} type="button" role="radio" aria-checked={m.axis === a} className={m.axis === a ? "on" : ""} onClick={() => void setPartMotion(o.key, partId, { axis: a, kind: m.kind })} title={a === "x" ? "Left–right axis" : a === "y" ? "Up–down axis" : "Front–back axis"}>
              {a.toUpperCase()}
            </button>
          ))}
          {!o.animate ? (
            <button type="button" className="motion-play" onClick={() => void setAnimate(o.key, true)}>
              <Icon name="play" size={12} /> Play
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Always there, whatever the generated panel offers: type an add-on or draw it on. */
function AddBar({ o, partIds, names }: { o: SceneObject; partIds: string[]; names: string[] }) {
  const readOnly = useStore((s) => s.readOnly);
  const [text, setText] = useState("");
  if (readOnly) return null;
  const busy = !!o.remixing;
  const target = names.length ? names.join(" + ").toLowerCase() : o.title.toLowerCase() || "it";
  return (
    <form
      className="add-bar"
      onSubmit={(e) => {
        e.preventDefault();
        const t = text.trim();
        if (!t || busy) return;
        void remix(o.key, t, partIds);
        setText("");
      }}
    >
      <label className="add-label" htmlFor="add-input">
        Add to {target}
      </label>
      <button type="button" className="ghost small draw-on" disabled={busy} onClick={() => openDraw({ addTo: o.key })}>
        <Icon name="pencil" size={14} /> Draw on it
      </button>
      <div className="add-row">
        <input
          id="add-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="e.g. add wheels, a hat, apples…"
          maxLength={200}
          disabled={busy}
          autoComplete="off"
        />
        <button type="submit" className="primary small add-go" disabled={busy || !text.trim()} title="Build it" aria-label="Build it">
          <Icon name="wand" size={16} />
        </button>
      </div>
    </form>
  );
}

export function Inspector() {
  const selection = useStore((s) => s.selection);
  const o = useStore((s) => s.objects.find((x) => x.key === selection?.key));
  const partIds = useMemo(() => selection?.partIds ?? [], [selection]);
  const panel = usePanel(o, partIds);
  const remixing = o?.remixing;
  const hintDismissed = useStore((s) => s.hintDismissed);

  if (!selection || !o) {
    if (hintDismissed) return null;
    return (
      <aside className="inspector empty" aria-label="Inspector">
        <button type="button" className="panel-close" onClick={dismissHint} title="Got it" aria-label="Dismiss hint">
          <Icon name="close" size={15} />
        </button>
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
        <button type="button" className="panel-close" onClick={clearSelection} title="Close (Esc)" aria-label="Close panel">
          <Icon name="close" size={15} />
        </button>
      </nav>
      {partIds.length ? <PartTools o={o} partIds={partIds} /> : <ObjectTools o={o} />}
      {partIds.length ? null : <LookBar o={o} />}
      {partIds.length ? <PartMotionBar o={o} partId={partIds[0]!} /> : <ObjectMotionBar o={o} />}
      {partIds.length ? null : <PartsList o={o} />}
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
      <AddBar o={o} partIds={partIds} names={names} />
    </aside>
  );
}
