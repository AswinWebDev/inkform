import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DrawPad } from "./draw/DrawPad.tsx";
import { HandsButton, HandsLayer } from "./hands/HandsLayer.tsx";
import { EXPORT_FORMATS, exportScene, type ExportFormat } from "./export.ts";
import {
  clearScene,
  clearSelection,
  closeDraw,
  editPart,
  duplicateObject,
  loadSharedScene,
  redo,
  removeObject,
  requestFocus,
  restoreLocal,
  setGizmo,
  setUiHidden,
  shareScene,
  toast,
  undo,
  useStore,
  zoomCamera,
  nudgePart,
} from "./state/store.ts";
import { nudgeDelta } from "./viewport/drag.ts";
import { Icon } from "./ui/Icon.tsx";
import { ScrollRow } from "./ui/ScrollRow.tsx";
import { Inspector } from "./ui/Inspector.tsx";
import { ObjectRail } from "./ui/ObjectRail.tsx";
import { Viewport } from "./viewport/Viewport.tsx";

export const APP_NAME = "Inkform";

function TopBar({ showSketch, setShowSketch }: { showSketch: boolean; setShowSketch: (v: boolean) => void }) {
  const canUndo = useStore((s) => s.past.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const readOnly = useStore((s) => s.readOnly);
  const hasReady = useStore((s) => s.objects.some((o) => o.status === "ready"));
  const [sharing, setSharing] = useState(false);
  return (
    <header className="topbar">
      <a className="brand" href="/" aria-label={`${APP_NAME} home`}>
        <span className="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 32 32">
            <path d="M6 24c4-10 9-16 14-16 3 0 4 2 3 4-2 5-9 6-9 10 0 3 5 3 9 0" />
          </svg>
        </span>
        <span className="brand-name">{APP_NAME}</span>
        <span className="brand-tag">draw it · Blender builds it · tap to tweak</span>
      </a>
      <ScrollRow className="topbar-actions" wrapClassName="topbar-scroll">
        <HandsButton />
        {hasReady ? (
          <>
            <button type="button" className="tool" onClick={() => zoomCamera(-1)} title="Zoom out (−)" aria-label="Zoom out">
              <Icon name="zoomout" />
            </button>
            <button type="button" className="tool" onClick={() => zoomCamera(1)} title="Zoom in (+)" aria-label="Zoom in">
              <Icon name="zoomin" />
            </button>
            <button type="button" className="tool" onClick={() => requestFocus("*")} title="Show everything (F)" aria-label="Show everything">
              <Icon name="frame" />
            </button>
          </>
        ) : null}
        {hasReady ? (
          <button type="button" className="tool" onClick={() => setUiHidden(true)} title="Hide menus for a clean view (H)">
            <Icon name="focus" />
            <span className="label">Hide menus</span>
          </button>
        ) : null}
        {hasReady ? (
          <button type="button" className={`tool ${showSketch ? "on" : ""}`} onClick={() => setShowSketch(!showSketch)} aria-pressed={showSketch} title="Overlay your drawing on the model">
            <Icon name="eye" />
            <span className="label">Compare with drawing</span>
          </button>
        ) : null}
        {!readOnly ? (
          <>
            <button type="button" className="tool" onClick={undo} disabled={!canUndo} title="Undo (⌘Z)" aria-label="Undo">
              <Icon name="undo" />
            </button>
            <button type="button" className="tool" onClick={redo} disabled={!canRedo} title="Redo (⇧⌘Z)" aria-label="Redo">
              <Icon name="redo" />
            </button>
            <ExportMenu disabled={!hasReady} />
            <button
              type="button"
              className="tool"
              disabled={!hasReady || sharing}
              onClick={async () => {
                setSharing(true);
                try {
                  const url = await shareScene();
                  await navigator.clipboard?.writeText(url).catch(() => {});
                  toast("View-only link copied to clipboard", "success");
                } catch (err) {
                  toast((err as Error).message, "error");
                } finally {
                  setSharing(false);
                }
              }}
              title="Copy a view-only link to this scene"
            >
              <Icon name="share" />
              <span className="label">Share</span>
            </button>
          </>
        ) : (
          <a className="primary small" href="/">
            Make your own
          </a>
        )}
      </ScrollRow>
    </header>
  );
}

function ExportMenu({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const selection = useStore((s) => s.selection);
  const selected = useStore((s) => s.objects.find((o) => o.key === s.selection?.key && o.status === "ready"));
  const count = useStore((s) => s.objects.filter((o) => o.status === "ready").length);
  const [scope, setScope] = useState<"object" | "scene">("object");
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // the menu floats over the page (the top bar's buttons may scroll sideways on a phone)
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    const r = ref.current?.getBoundingClientRect();
    if (r) setAt({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
    const close = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !menuRef.current?.contains(t)) setOpen(false);
    };
    const shut = () => setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", close);
    window.addEventListener("resize", shut);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", shut);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);
  useEffect(() => {
    setScope(selected ? "object" : "scene");
  }, [selected, selection?.key]);
  const run = async (f: ExportFormat) => {
    setBusy(true);
    try {
      const key = scope === "object" || f === "blend" ? (selected?.key ?? undefined) : undefined;
      await exportScene(f, key);
      setOpen(false);
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className={`tool ${open ? "on" : ""}`} disabled={disabled} onClick={() => setOpen(!open)} aria-expanded={open} title="Download as GLB, USDZ, OBJ, STL or .blend">
        <Icon name="download" />
        <span className="label">Export</span>
      </button>
      {open && at
        ? createPortal(
        <div className="menu floating" role="menu" ref={menuRef} style={{ top: at.top, right: at.right }}>
          <div className="seg" role="radiogroup" aria-label="What to export">
            <button type="button" role="radio" aria-checked={scope === "object"} className={scope === "object" ? "on" : ""} disabled={!selected} onClick={() => setScope("object")} title={selected ? undefined : "Tap an object first"}>
              {selected ? selected.title : "Selected object"}
            </button>
            <button type="button" role="radio" aria-checked={scope === "scene"} className={scope === "scene" ? "on" : ""} onClick={() => setScope("scene")}>
              Whole scene{count > 1 ? ` (${count})` : ""}
            </button>
          </div>
          {EXPORT_FORMATS.map((f) => {
            const off = busy || (f.id === "blend" && !(selected || count === 1));
            return (
              <button key={f.id} type="button" role="menuitem" className="menu-item" disabled={off} onClick={() => void run(f.id)}>
                <strong>{f.label}</strong>
                <span>{f.note}</span>
              </button>
            );
          })}
        </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.tone}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function App() {
  const drawOpen = useStore((s) => s.drawOpen);
  const readOnly = useStore((s) => s.readOnly);
  const uiHidden = useStore((s) => s.uiHidden);
  const [showSketch, setShowSketch] = useState(false);
  const [booted, setBooted] = useState(false);

  useEffect(() => {
    const scene = new URLSearchParams(location.search).get("scene");
    (scene ? loadSharedScene(scene).catch(() => toast("That shared scene could not be found.", "error")) : restoreLocal()).finally(() => setBooted(true));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useStore.getState();
      if (s.drawOpen) return;
      const target = e.target as HTMLElement;
      // shortcuts work everywhere except where the person is typing text
      if (target.closest('textarea, [contenteditable], input:not([type="range"]):not([type="color"]):not([type="checkbox"])')) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
      } else if (e.key === "Escape") {
        if (s.gizmo) useStore.setState({ gizmo: null });
        else {
          clearSelection();
          closeDraw();
        }
      } else if (!mod && ["g", "r", "s"].includes(e.key.toLowerCase()) && s.selection?.partIds.length === 1 && !s.readOnly) {
        const mode = e.key.toLowerCase() === "g" ? "translate" : e.key.toLowerCase() === "r" ? "rotate" : "scale";
        void setGizmo(s.selection.key, s.selection.partIds[0]!, s.gizmo === mode ? null : mode);
      } else if ((e.key === "Delete" || e.key === "Backspace") && s.selection && !s.readOnly) {
        // the selected part goes; the whole object only when the object itself is selected
        if (s.selection.partIds.length) void editPart(s.selection.key, s.selection.partIds[0]!, "delete");
        else removeObject(s.selection.key);
      } else if (e.key.toLowerCase() === "f" && !mod) {
        requestFocus("*");
      } else if (nudgeDelta(e.key, e.shiftKey, e.altKey) && s.gizmo === "translate" && s.selection?.partIds.length === 1 && !s.readOnly && !mod && !target.closest('input[type="range"]')) {
        // with Move on, the arrow keys place the part precisely
        e.preventDefault();
        nudgePart(s.selection.key, s.selection.partIds[0]!, nudgeDelta(e.key, e.shiftKey, e.altKey)!);
      } else if ((e.key === "+" || e.key === "=") && !mod) {
        zoomCamera(1);
      } else if ((e.key === "-" || e.key === "_") && !mod) {
        zoomCamera(-1);
      } else if (e.key.toLowerCase() === "h" && !mod) {
        setUiHidden(!s.uiHidden);
      } else if (e.key.toLowerCase() === "d" && !mod && s.selection && !s.readOnly) {
        if (s.selection.partIds.length) void editPart(s.selection.key, s.selection.partIds[0]!, "duplicate");
        else void duplicateObject(s.selection.key);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className={`app${readOnly ? " read-only" : ""}${uiHidden ? " ui-hidden" : ""}`}>
      <TopBar showSketch={showSketch} setShowSketch={setShowSketch} />
      <main className="stage">
        <div className="viewport">
          <Viewport showSketch={showSketch} />
        </div>
        {uiHidden ? (
          <button type="button" className="ui-restore" onClick={() => setUiHidden(false)} title="Show menus (H)">
            <Icon name="focus" size={16} /> Show menus
          </button>
        ) : (
          <>
            <ObjectRail />
            <Inspector />
          </>
        )}
        {readOnly ? <div className="readonly-banner">You're viewing a shared scene</div> : null}
      </main>
      {booted && drawOpen && !readOnly ? <DrawPad /> : null}
      <Toasts />
      <HandsLayer />
    </div>
  );
}
