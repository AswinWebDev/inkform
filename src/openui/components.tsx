import { useIsStreaming, useTriggerAction, type ComponentRenderProps } from "@openuidev/react-lang";
import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import type { Finish } from "../../shared/plan.ts";
import { buildLibrary, FINISH_IDS, type RendererMap } from "../../shared/openui-library.ts";
import type { ParamInfo } from "../api.ts";
import { commitParams, previewParams, resetParams, setMaterial, useStore } from "../state/store.ts";
import { FINISH_SWATCH_CSS } from "../viewport/assets.ts";
import { Icon } from "../ui/Icon.tsx";

/** Which object / parts the rendered panel controls. */
export const PanelTarget = createContext<{ objKey: string; partIds: string[] }>({ objKey: "", partIds: [] });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type P<T = any> = ComponentRenderProps<T>;

function useParam(id: string | undefined): { param: ParamInfo | undefined; value: number; key: string } {
  const { objKey } = useContext(PanelTarget);
  const param = useStore((s) => s.objects.find((o) => o.key === objKey)?.params.find((p) => p.id === id));
  const value = useStore((s) => (id ? (s.objects.find((o) => o.key === objKey)?.values[id] ?? param?.value ?? 0) : 0));
  return { param, value, key: objKey };
}

export function formatValue(p: ParamInfo, v: number): string {
  switch (p.kind) {
    case "factor":
      return `${Math.round(v * 100)}%`;
    case "angle":
      return `${Math.round(v)}°`;
    case "count":
      return String(Math.round(v));
    case "toggle":
      return v > 0.5 ? "On" : "Off";
    default:
      return `${v.toFixed(2)}${p.unit && p.unit !== "×" ? ` ${p.unit}` : ""}`;
  }
}

/** Shared drag-edit lifecycle: snapshot before, live preview, commit for undo on release. */
function useEdit(objKey: string, id: string) {
  const before = useRef<Record<string, number> | null>(null);
  return {
    begin(current: number) {
      if (!before.current) before.current = { [id]: current };
    },
    change(v: number) {
      previewParams(objKey, { [id]: v });
    },
    end(v: number) {
      const b = before.current ?? { [id]: v };
      before.current = null;
      commitParams(objKey, b, { [id]: v });
    },
  };
}

function Panel({ props, renderNode }: P) {
  return (
    <div className="oui-panel">
      <header className="oui-head">
        <h2>{props.title}</h2>
        {props.subtitle ? <p>{props.subtitle}</p> : null}
      </header>
      <div className="oui-body">{renderNode(props.children)}</div>
    </div>
  );
}

function Section({ props, renderNode }: P) {
  return (
    <section className="oui-section">
      {props.title ? <h3>{props.title}</h3> : null}
      <div className="oui-stack">{renderNode(props.children)}</div>
    </section>
  );
}

function Drawn({ props }: P) {
  if (!props.text) return null;
  return (
    <div className="oui-drawn">
      <Icon name="pencil" />
      <span>
        You drew <strong>{props.text}</strong>
      </span>
    </div>
  );
}

function ParamLabel({ label, hint, value, onReset }: { label: string; hint?: string; value: string; onReset: () => void }) {
  return (
    <div className="oui-label" onDoubleClick={onReset} title="Double-click to reset">
      <span className="oui-label-text">
        {label}
        {hint ? <em>{hint}</em> : null}
      </span>
      <span className="oui-value">{value}</span>
    </div>
  );
}

function SliderControl({ param, value, objKey, label, hint }: { param: ParamInfo; value: number; objKey: string; label: string; hint?: string }) {
  const edit = useEdit(objKey, param.id);
  const pct = ((value - param.min) / (param.max - param.min)) * 100;
  const defPct = ((param.value - param.min) / (param.max - param.min)) * 100;
  return (
    <div className="oui-control">
      <ParamLabel label={label} hint={hint} value={formatValue(param, value)} onReset={() => resetParams(objKey, [param.id])} />
      <div className="oui-slider" style={{ ["--pct" as string]: `${pct}%`, ["--def" as string]: `${defPct}%` }}>
        <input
          type="range"
          min={param.min}
          max={param.max}
          step={param.step ?? (param.max - param.min) / 200}
          value={value}
          aria-label={label}
          onPointerDown={() => edit.begin(value)}
          onKeyDown={() => edit.begin(value)}
          onChange={(e) => {
            edit.begin(value);
            edit.change(Number(e.target.value));
          }}
          onPointerUp={(e) => edit.end(Number((e.target as HTMLInputElement).value))}
          onKeyUp={(e) => edit.end(Number((e.target as HTMLInputElement).value))}
          onBlur={(e) => edit.end(Number(e.target.value))}
        />
        <span className="oui-slider-default" />
      </div>
    </div>
  );
}

function AngleControl({ param, value, objKey, label, hint }: { param: ParamInfo; value: number; objKey: string; label: string; hint?: string }) {
  const edit = useEdit(objKey, param.id);
  const dial = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);
  const range = param.max - param.min;
  // the dial sweeps 270°, centred at the top
  const toAngle = (v: number) => -135 + ((v - param.min) / range) * 270;
  const fromPointer = (e: React.PointerEvent) => {
    const r = dial.current!.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2);
    const dy = e.clientY - (r.top + r.height / 2);
    let a = (Math.atan2(dx, -dy) * 180) / Math.PI; // 0 = up
    a = Math.max(-135, Math.min(135, a));
    const v = param.min + ((a + 135) / 270) * range;
    return Math.round(v / (param.step ?? 1)) * (param.step ?? 1);
  };
  const angle = toAngle(value);
  return (
    <div className="oui-control oui-angle">
      <div
        ref={dial}
        className={`oui-dial${active ? " active" : ""}`}
        role="slider"
        aria-label={label}
        aria-valuemin={param.min}
        aria-valuemax={param.max}
        aria-valuenow={value}
        tabIndex={0}
        onPointerDown={(e) => {
          (e.target as Element).setPointerCapture(e.pointerId);
          setActive(true);
          edit.begin(value);
          edit.change(fromPointer(e));
        }}
        onPointerMove={(e) => {
          if (!active) return;
          edit.change(fromPointer(e));
        }}
        onPointerUp={(e) => {
          setActive(false);
          edit.end(fromPointer(e));
        }}
        onKeyDown={(e) => {
          const step = (param.step ?? 1) * (e.shiftKey ? 10 : 1);
          if (e.key === "ArrowRight" || e.key === "ArrowUp") {
            edit.begin(value);
            edit.end(Math.min(param.max, value + step));
          } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
            edit.begin(value);
            edit.end(Math.max(param.min, value - step));
          }
        }}
      >
        <svg viewBox="-30 -30 60 60">
          <path d={arc(-135, 135, 24)} className="track" />
          <path d={arc(Math.min(toAngle(param.value), angle), Math.max(toAngle(param.value), angle), 24)} className="fill" />
          <line x1="0" y1="0" x2={24 * Math.sin((angle * Math.PI) / 180)} y2={-24 * Math.cos((angle * Math.PI) / 180)} className="needle" />
          <circle r="4" className="hub" />
        </svg>
      </div>
      <ParamLabel label={label} hint={hint} value={formatValue(param, value)} onReset={() => resetParams(objKey, [param.id])} />
    </div>
  );
}

function arc(a0: number, a1: number, r: number) {
  const p = (a: number) => [r * Math.sin((a * Math.PI) / 180), -r * Math.cos((a * Math.PI) / 180)];
  const [x0, y0] = p(a0);
  const [x1, y1] = p(a1);
  const large = a1 - a0 > 180 ? 1 : 0;
  return `M ${x0} ${y0} A ${r} ${r} 0 ${large} 1 ${x1} ${y1}`;
}

function StepperControl({ param, value, objKey, label }: { param: ParamInfo; value: number; objKey: string; label: string }) {
  const set = (v: number) => commitParams(objKey, { [param.id]: value }, { [param.id]: Math.min(param.max, Math.max(param.min, v)) });
  return (
    <div className="oui-control oui-stepper">
      <span className="oui-label-text">{label}</span>
      <div className="oui-stepper-box">
        <button type="button" aria-label={`Fewer ${label}`} disabled={value <= param.min} onClick={() => set(value - 1)}>
          −
        </button>
        <span>{Math.round(value)}</span>
        <button type="button" aria-label={`More ${label}`} disabled={value >= param.max} onClick={() => set(value + 1)}>
          +
        </button>
      </div>
    </div>
  );
}

function ToggleControl({ param, value, objKey, label }: { param: ParamInfo; value: number; objKey: string; label: string }) {
  const on = value > 0.5;
  return (
    <button type="button" className={`oui-control oui-toggle${on ? " on" : ""}`} onClick={() => commitParams(objKey, { [param.id]: value }, { [param.id]: on ? 0 : 1 })}>
      <span className="oui-label-text">{label}</span>
      <span className="oui-switch" />
    </button>
  );
}

/** One component per bound control kind; the real parameter kind wins, so a mismatch never breaks. */
function BoundControl({ props }: P<{ param: string; label: string; hint?: string }>) {
  const { param, value, key } = useParam(props.param);
  if (!param) return null; // unknown capability: render nothing rather than a dead control
  const label = props.label || param.label;
  switch (param.kind) {
    case "angle":
      return <AngleControl param={param} value={value} objKey={key} label={label} hint={props.hint} />;
    case "count":
      return <StepperControl param={param} value={value} objKey={key} label={label} />;
    case "toggle":
      return <ToggleControl param={param} value={value} objKey={key} label={label} />;
    default:
      return <SliderControl param={param} value={value} objKey={key} label={label} hint={props.hint} />;
  }
}

function useSelectionMaterial() {
  const { objKey, partIds } = useContext(PanelTarget);
  const parts = useStore((s) => s.objects.find((o) => o.key === objKey)?.parts);
  const sel = (parts ?? []).filter((p) => partIds.length === 0 || partIds.includes(p.id));
  return { objKey, partIds, color: sel[0]?.color, finish: sel[0]?.finish };
}

function readItems(list: unknown): Record<string, unknown>[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => (x && typeof x === "object" && "props" in (x as object) ? ((x as { props: Record<string, unknown> }).props ?? {}) : (x as Record<string, unknown>)))
    .filter(Boolean);
}

function Paint({ props }: P) {
  const { objKey, partIds, color } = useSelectionMaterial();
  const swatches = readItems(props.swatches).filter((s) => typeof s.color === "string" && /^#[0-9a-fA-F]{6}$/.test(s.color as string));
  const [custom, setCustom] = useState(color ?? "#888888");
  return (
    <div className="oui-control">
      <span className="oui-label-text">{props.label || "Paint"}</span>
      <div className="oui-swatches">
        {swatches.map((s) => {
          const c = (s.color as string).toLowerCase();
          return (
            <button
              key={c}
              type="button"
              className={`oui-swatch${color === c ? " on" : ""}`}
              style={{ background: c }}
              title={String(s.name ?? c)}
              aria-label={String(s.name ?? c)}
              onClick={() => setMaterial(objKey, partIds, { color: c })}
            />
          );
        })}
        <label className="oui-swatch oui-swatch-custom" title="Any colour">
          <input
            type="color"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            onBlur={(e) => setMaterial(objKey, partIds, { color: e.target.value.toLowerCase() })}
          />
        </label>
      </div>
    </div>
  );
}

function Swatch({ props }: P) {
  // Swatches are drawn by Paint; standalone ones still show their colour.
  return <span className="oui-swatch" style={{ background: props.color }} title={props.name} />;
}

function FinishPicker({ props }: P) {
  const { objKey, partIds, finish } = useSelectionMaterial();
  const options = (Array.isArray(props.options) ? props.options : []).map(String).filter((f: string) => (FINISH_IDS as readonly string[]).includes(f)) as Finish[];
  if (!options.length) return null;
  return (
    <div className="oui-control">
      <span className="oui-label-text">{props.label || "Finish"}</span>
      <div className="oui-finishes">
        {options.map((f) => (
          <button key={f} type="button" className={`oui-finish${finish === f ? " on" : ""}`} onClick={() => setMaterial(objKey, partIds, { finish: f })}>
            <span className="ball" style={{ background: FINISH_SWATCH_CSS[f] }} />
            {f}
          </button>
        ))}
      </div>
    </div>
  );
}

function Chips({ props, renderNode }: P) {
  return (
    <div className="oui-control">
      {props.label ? <span className="oui-label-text">{props.label}</span> : null}
      <div className="oui-chips">{renderNode(props.chips)}</div>
    </div>
  );
}

function Chip({ props }: P<{ label: string; action?: { steps?: { type: string; name?: string }[] } }>) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const { objKey } = useContext(PanelTarget);
  const remixing = useStore((s) => s.objects.find((o) => o.key === objKey)?.remixing);
  const step = props.action?.steps?.[0];
  const kind = step?.type === "custom_action" ? step.name : step?.type;
  const icon = kind === "Remix" ? "sparkle" : kind === "Select" ? "arrow" : kind === "SetParams" ? "sliders" : "dot";
  return (
    <button
      type="button"
      className={`oui-chip oui-chip-${(kind ?? "x").toLowerCase()}`}
      disabled={streaming || !props.action || (kind === "Remix" && !!remixing)}
      onClick={() => trigger(props.label, undefined, props.action as never)}
      title={kind === "Remix" ? "Rebuilds geometry with AI" : undefined}
    >
      <Icon name={icon} />
      {props.label}
    </button>
  );
}

function Note({ props }: P) {
  return props.text ? <p className="oui-note">{props.text}</p> : null;
}

const renderers: RendererMap = {
  Panel,
  Section,
  Drawn,
  Slider: BoundControl,
  Angle: BoundControl,
  Stepper: BoundControl,
  Toggle: BoundControl,
  Paint,
  Swatch,
  Finish: FinishPicker,
  Chips,
  Chip,
  Note,
};

/** Module-scope library: the Renderer caches its parser per library object. */
export const library = buildLibrary(renderers);

export function PanelFrame({ children }: { children: ReactNode }) {
  return <div className="oui-frame">{children}</div>;
}
