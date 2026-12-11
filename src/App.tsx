import { useEffect, useState } from "react";
import { DrawPad } from "./draw/DrawPad.tsx";
import {
  clearSelection,
  closeDraw,
  duplicateObject,
  loadSharedScene,
  redo,
  removeObject,
  restoreLocal,
  shareScene,
  toast,
  undo,
  useStore,
} from "./state/store.ts";
import { Icon } from "./ui/Icon.tsx";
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
      <div className="topbar-actions">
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
      </div>
    </header>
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
        clearSelection();
        closeDraw();
      } else if ((e.key === "Delete" || e.key === "Backspace") && s.selection && s.selection.partIds.length === 0 && !s.readOnly) {
        removeObject(s.selection.key);
      } else if (e.key.toLowerCase() === "d" && !mod && s.selection && !s.readOnly) {
        void duplicateObject(s.selection.key);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className={`app${readOnly ? " read-only" : ""}`}>
      <TopBar showSketch={showSketch} setShowSketch={setShowSketch} />
      <main className="stage">
        <div className="viewport">
          <Viewport showSketch={showSketch} />
        </div>
        <ObjectRail />
        <Inspector />
        {readOnly ? <div className="readonly-banner">You're viewing a shared scene</div> : null}
      </main>
      {booted && drawOpen && !readOnly ? <DrawPad /> : null}
      <Toasts />
    </div>
  );
}
