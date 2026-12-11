import { useMemo } from "react";
import { normalizeStrokes } from "../../shared/geometry.ts";
import { chooseInterpretation, clearScene, openDraw, removeObject, requestFocus, retry, select, setRailCollapsed, useStore, type SceneObject } from "../state/store.ts";

/** Picking an object in the list selects it and turns the camera to it. */
function pick(o: SceneObject) {
  if (o.status !== "ready") return;
  select(o.key, []);
  requestFocus(o.key);
}
import { Icon, Spinner } from "./Icon.tsx";
import { ScrollRow } from "./ScrollRow.tsx";

export function SketchThumb({ o, size = 72 }: { o: SceneObject; size?: number }) {
  const paths = useMemo(() => {
    const strokes = o.strokes.length ? o.strokes : normalizeStrokes(o.rawStrokes).strokes;
    return strokes
      .filter((s) => s.points.length > 1)
      .map((s) => s.points.map(([x, y], i) => `${i ? "L" : "M"}${(x * 44).toFixed(1)} ${(-y * 44).toFixed(1)}`).join(""));
  }, [o.strokes, o.rawStrokes]);
  return (
    <svg className="thumb" width={size} height={size} viewBox="-50 -50 100 100" aria-hidden="true">
      {paths.map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}

const STEPS: { stage: SceneObject["stage"]; label: string }[] = [
  { stage: "reading", label: "Reading your drawing" },
  { stage: "building", label: "Building in Blender" },
  { stage: "ready", label: "Ready to edit" },
];

function stageIndex(s: SceneObject["stage"]) {
  if (s === "thinking") return 0;
  if (s === "failed") return -1;
  return STEPS.findIndex((x) => x.stage === s);
}

function Progress({ o }: { o: SceneObject }) {
  const at = stageIndex(o.stage);
  return (
    <ol className="progress">
      {STEPS.slice(0, 2).map((s, i) => {
        const done = at > i || o.status === "ready";
        const active = at === i && o.status === "generating";
        return (
          <li key={s.stage} className={done ? "done" : active ? "active" : ""}>
            <span className="mark">{done ? <Icon name="check" size={13} /> : active ? <Spinner size={12} /> : null}</span>
            <span>
              {i === 1 && o.parts.length ? `Building in Blender · ${o.parts.length} part${o.parts.length > 1 ? "s" : ""}` : s.label}
            </span>
          </li>
        );
      })}
      {o.parts.length ? (
        <li className="parts">
          {o.parts.map((p) => (
            <span key={p.id} className="part-pill" style={{ ["--c" as string]: p.color }}>
              {p.name}
            </span>
          ))}
        </li>
      ) : null}
    </ol>
  );
}

function Card({ o, selected, newest }: { o: SceneObject; selected: boolean; newest: boolean }) {
  const readOnly = useStore((s) => s.readOnly);
  const generating = o.status === "generating";
  const failed = o.status === "failed";
  // details only where they matter: the object in hand, one being built, or a question to answer
  const open = selected || generating || failed || (newest && !!o.ambiguity);
  return (
    <article
      className={`obj-card${selected ? " selected" : ""}${failed ? " failed" : ""}${open ? " open" : " compact"}`}
      onClick={() => pick(o)}
      aria-busy={generating}
    >
      <div className="obj-card-top">
        <SketchThumb o={o} />
        <div className="obj-card-meta">
          <h3>{o.title || (failed ? "Not built" : "Reading…")}</h3>
          {o.status === "ready" ? (
            <p className="muted">
              {o.parts.length} parts{o.readyMs ? ` · built in ${(o.readyMs / 1000).toFixed(1)}s` : ""}
            </p>
          ) : generating ? (
            <p className="muted live">{o.stageMessage}</p>
          ) : (
            <p className="error-text">{o.error}</p>
          )}
        </div>
      </div>
      {open && o.features.length ? (
        <ul className="features" aria-label="What you drew">
          {o.features.map((f) => (
            <li key={f.text} className={f.status ?? ""} title={f.status ? `Feature ${f.status}` : undefined}>
              <Icon name={f.status === "missing" ? "close" : "check"} size={12} />
              {f.text}
            </li>
          ))}
        </ul>
      ) : null}
      {generating ? <Progress o={o} /> : null}
      {open && o.reviewing && !o.ambiguity ? (
        <p className="reviewing">
          <Spinner size={11} /> Double-checking how I read your drawing…
        </p>
      ) : null}
      {open && o.ambiguity && o.status === "ready" && !readOnly ? (
        <div className="ambiguity" onClick={(e) => e.stopPropagation()}>
          <span>
            <strong>Did I read that right?</strong> {o.ambiguity.question}
          </span>
          <div className="ambiguity-options">
            {o.ambiguity.options.map((opt, i) => (
              <button key={opt.label} type="button" className={i === 0 ? "on" : ""} disabled={i === 0} onClick={() => chooseInterpretation(o.key, opt)} title={opt.description}>
                {i === 0 ? <Icon name="check" size={12} /> : null}
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {open && !readOnly ? (
        <div className="obj-card-actions" onClick={(e) => e.stopPropagation()}>
          {failed ? (
            <button type="button" className="primary small" onClick={() => retry(o.key)}>
              Try again
            </button>
          ) : null}
          {!generating ? (
            <button type="button" className="ghost small" onClick={() => openDraw({ replaceKey: o.key })} title="Change the drawing and rebuild">
              <Icon name="redraw" size={14} /> Redraw
            </button>
          ) : null}
          {failed ? (
            <button type="button" className="ghost small" onClick={() => removeObject(o.key)}>
              Discard
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function MiniCard({ o, selected }: { o: SceneObject; selected: boolean }) {
  return (
    <button
      type="button"
      className={`obj-mini${selected ? " selected" : ""}${o.status === "failed" ? " failed" : ""}`}
      onClick={() => pick(o)}
      title={o.title || "Reading…"}
      aria-label={o.title || "Object being built"}
    >
      <SketchThumb o={o} size={52} />
      {o.status === "generating" ? <Spinner size={12} /> : null}
    </button>
  );
}

export function ObjectRail() {
  const objects = useStore((s) => s.objects);
  const selection = useStore((s) => s.selection);
  const readOnly = useStore((s) => s.readOnly);
  const collapsed = useStore((s) => s.railCollapsed);
  if (!objects.length) return null;
  const newest = objects[objects.length - 1]?.key;
  if (collapsed) {
    return (
      <aside className="rail collapsed" aria-label="Your objects">
        <button type="button" className="rail-toggle" onClick={() => setRailCollapsed(false)} title="Show the object list" aria-label="Show the object list">
          <Icon name="chevr" size={16} />
        </button>
        {!readOnly ? (
          <button type="button" className="primary draw-mini" onClick={() => openDraw()} title="Draw another" aria-label="Draw another">
            <Icon name="pencil" />
          </button>
        ) : null}
        <ScrollRow className="rail-list" active={selection?.key}>
          {objects.map((o) => (
            <MiniCard key={o.key} o={o} selected={selection?.key === o.key} />
          ))}
        </ScrollRow>
      </aside>
    );
  }
  return (
    <aside className="rail" aria-label="Your objects">
      <div className="rail-head">
        {!readOnly ? (
          <button type="button" className="primary draw-new" onClick={() => openDraw()}>
            <Icon name="pencil" /> Draw another
          </button>
        ) : null}
        <button type="button" className="rail-toggle" onClick={() => setRailCollapsed(true)} title="Shrink the object list" aria-label="Shrink the object list">
          <Icon name="chevl" size={16} />
        </button>
      </div>
      {!readOnly && objects.length > 1 ? (
        <button
          type="button"
          className="start-over"
          onClick={() => {
            if (window.confirm(`Start over? This removes all ${objects.length} objects from your scene.`)) clearScene();
          }}
        >
          <Icon name="restart" size={13} /> Start over
        </button>
      ) : null}
      <ScrollRow className="rail-list" active={selection?.key}>
        {objects.map((o) => (
          <Card key={o.key} o={o} selected={selection?.key === o.key} newest={o.key === newest} />
        ))}
      </ScrollRow>
    </aside>
  );
}
