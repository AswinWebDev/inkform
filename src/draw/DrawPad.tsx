import { getStroke } from "perfect-freehand";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { normalizeStrokes } from "../../shared/geometry.ts";
import { addDrawing, closeDraw, generate, getObject, useStore, type RawStroke } from "../state/store.ts";
import { Icon } from "../ui/Icon.tsx";

type Tool = "pen" | "eraser";
const DRAFT_KEY = "inkform.draft.v1";

const SAMPLES = [
  { id: "plane", label: "Twin-fin plane", emoji: "✈️" },
  { id: "teapot", label: "Loop-handle teapot", emoji: "🫖" },
  { id: "lamp", label: "Table lamp", emoji: "💡" },
];

function strokePath(points: number[][], size: number): Path2D {
  const outline = getStroke(points, {
    size,
    thinning: 0.55,
    smoothing: 0.55,
    streamline: 0.45,
    simulatePressure: !points.some((p) => p[2] !== undefined && p[2] !== 0.5),
    start: { taper: 0, cap: true },
    end: { taper: 0, cap: true },
  });
  const path = new Path2D();
  if (!outline.length) return path;
  path.moveTo(outline[0]![0], outline[0]![1]);
  for (let i = 1; i < outline.length; i++) {
    const [x0, y0] = outline[i - 1]!;
    const [x1, y1] = outline[i]!;
    path.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
  }
  path.closePath();
  return path;
}

function distToStroke(p: [number, number], s: RawStroke): number {
  let best = Infinity;
  const pts = s.points;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[i + 1] ?? a;
    const dx = b[0]! - a[0]!,
      dy = b[1]! - a[1]!;
    const len2 = dx * dx + dy * dy || 1e-9;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]!) * dx + (p[1] - a[1]!) * dy) / len2));
    best = Math.min(best, Math.hypot(a[0]! + t * dx - p[0], a[1]! + t * dy - p[1]));
  }
  return best;
}

export function DrawPad() {
  const drawFor = useStore((s) => s.drawFor);
  const hasObjects = useStore((s) => s.objects.length > 0);
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<[number, number]>([800, 560]);
  const [tool, setTool] = useState<Tool>("pen");
  // Draw on it: the object's own drawing sits underneath, in its drawing coordinates
  const addTo = drawFor?.addTo ? getObject(drawFor.addTo) : undefined;
  const underlay = useMemo(() => {
    if (!addTo) return [];
    const list = addTo.strokes.length ? addTo.strokes : normalizeStrokes(addTo.rawStrokes).strokes;
    return list.map((s) => s.points);
  }, [addTo]);
  const [strokes, setStrokes] = useState<RawStroke[]>(() => {
    if (drawFor?.addTo) return [];
    const editing = drawFor?.replaceKey ? getObject(drawFor.replaceKey) : undefined;
    if (editing) return editing.rawStrokes;
    try {
      return JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "[]");
    } catch {
      return [];
    }
  });
  const [redoStack, setRedoStack] = useState<RawStroke[][]>([]);
  const [history, setHistory] = useState<RawStroke[][]>([]);
  const current = useRef<RawStroke | null>(null);
  const erasing = useRef<{ removed: boolean; before: RawStroke[] } | null>(null);
  const replay = useRef<number | null>(null);
  const [replaying, setReplaying] = useState(false);
  const editing = !!drawFor?.replaceKey;
  const penSize = Math.max(3.2, Math.min(size[0], size[1]) / 150);
  // drawing units -> pad pixels for the underlay (and back for the new lines)
  const unit = Math.min(size[0], size[1]) / 2.7;
  const toPad = useCallback(([x, y]: number[]) => [size[0] / 2 + x! * unit, size[1] / 2 - y! * unit], [size, unit]);

  // keep the canvas sized to its box (CSS pixels; strokes are stored in CSS pixels)
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setSize([Math.max(200, Math.round(r.width)), Math.max(200, Math.round(r.height))]);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const draw = useCallback(
    (list: RawStroke[], live?: RawStroke | null) => {
      const c = canvas.current;
      if (!c) return;
      const dpr = window.devicePixelRatio || 1;
      if (c.width !== size[0] * dpr || c.height !== size[1] * dpr) {
        c.width = size[0] * dpr;
        c.height = size[1] * dpr;
      }
      const ctx = c.getContext("2d")!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size[0], size[1]);
      if (underlay.length) {
        ctx.fillStyle = "#cdbfa8";
        for (const pts of underlay) ctx.fill(strokePath(pts.map(toPad), penSize * 0.8));
      }
      ctx.fillStyle = "#1d1b19";
      for (const s of list) ctx.fill(strokePath(s.points, penSize));
      if (live) ctx.fill(strokePath(live.points, penSize));
    },
    [size, penSize, underlay, toPad],
  );

  useEffect(() => {
    draw(strokes, current.current);
    if (!editing && !addTo) {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(strokes));
      } catch {
        /* ignore */
      }
    }
  }, [strokes, draw, editing, addTo]);

  const commit = (next: RawStroke[], prev: RawStroke[]) => {
    setHistory((h) => [...h.slice(-80), prev]);
    setRedoStack([]);
    setStrokes(next);
  };

  const point = (e: React.PointerEvent | PointerEvent): number[] => {
    const r = canvas.current!.getBoundingClientRect();
    const pressure = e.pointerType === "pen" ? e.pressure || 0.5 : 0.5;
    return [Math.round((e.clientX - r.left) * 10) / 10, Math.round((e.clientY - r.top) * 10) / 10, pressure];
  };

  const eraseAt = (p: number[]) => {
    const radius = Math.max(10, penSize * 3);
    setStrokes((list) => {
      const keep = list.filter((s) => distToStroke([p[0]!, p[1]!], s) > radius);
      if (keep.length !== list.length && erasing.current) erasing.current.removed = true;
      return keep;
    });
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (replaying) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* some pens and synthetic events have no capturable pointer; drawing still works */
    }
    const p = point(e);
    if (tool === "eraser" || e.button === 5) {
      erasing.current = { removed: false, before: strokes };
      eraseAt(p);
      return;
    }
    current.current = { id: `s${Date.now()}`, points: [p] };
    draw(strokes, current.current);
  };

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (erasing.current) {
      eraseAt(point(e));
      return;
    }
    const s = current.current;
    if (!s) return;
    const events = typeof e.nativeEvent.getCoalescedEvents === "function" ? e.nativeEvent.getCoalescedEvents() : [e.nativeEvent];
    for (const ev of events.length ? events : [e.nativeEvent]) s.points.push(point(ev));
    draw(strokes, s);
  };

  const onUp = () => {
    if (erasing.current) {
      const { removed, before } = erasing.current;
      erasing.current = null;
      if (removed) {
        setHistory((h) => [...h.slice(-80), before]);
        setRedoStack([]);
      }
      return;
    }
    const s = current.current;
    current.current = null;
    if (!s) return;
    if (s.points.length === 1) s.points.push([s.points[0]![0]! + 0.6, s.points[0]![1]! + 0.6, s.points[0]![2]!]);
    commit([...strokes, s], strokes);
  };

  const undo = () => {
    const prev = history.at(-1);
    if (!prev) return;
    setHistory((h) => h.slice(0, -1));
    setRedoStack((r) => [...r, strokes]);
    setStrokes(prev);
  };
  const redo = () => {
    const next = redoStack.at(-1);
    if (!next) return;
    setRedoStack((r) => r.slice(0, -1));
    setHistory((h) => [...h, strokes]);
    setStrokes(next);
  };
  const clear = () => {
    if (strokes.length) commit([], strokes);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) redo();
        else undo();
      } else if (e.key === "e") setTool("eraser");
      else if (e.key === "p" || e.key === "b") setTool("pen");
      else if (e.key === "Escape" && hasObjects) closeDraw();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  /** Loads a sample and replays it stroke by stroke, like someone drawing it. */
  const loadSample = async (id: string) => {
    if (replay.current) cancelAnimationFrame(replay.current);
    const res = await fetch(`/samples/${id}.json`);
    const data = (await res.json()) as { width: number; height: number; strokes: RawStroke[] };
    const allX = data.strokes.flatMap((s) => s.points.map((p) => p[0]!));
    const allY = data.strokes.flatMap((s) => s.points.map((p) => p[1]!));
    const [minX, maxX, minY, maxY] = [Math.min(...allX), Math.max(...allX), Math.min(...allY), Math.max(...allY)];
    const k = Math.min((size[0] * 0.72) / (maxX - minX), (size[1] * 0.66) / (maxY - minY));
    const ox = (size[0] - (maxX - minX) * k) / 2 - minX * k;
    const oy = (size[1] - (maxY - minY) * k) / 2 - minY * k;
    const fitted = data.strokes.map((s, i) => ({ id: `s${i + 1}`, points: s.points.map((p) => [Math.round((p[0]! * k + ox) * 10) / 10, Math.round((p[1]! * k + oy) * 10) / 10, 0.5]) }));
    const before = strokes;
    const total = fitted.reduce((n, s) => n + s.points.length, 0);
    const start = performance.now();
    const duration = 1400;
    setReplaying(true);
    const step = () => {
      const t = Math.min((performance.now() - start) / duration, 1);
      let budget = Math.round(total * t);
      const partial: RawStroke[] = [];
      for (const s of fitted) {
        if (budget <= 0) break;
        partial.push({ id: s.id, points: s.points.slice(0, Math.max(2, budget)) });
        budget -= s.points.length;
      }
      draw(partial);
      if (t < 1) replay.current = requestAnimationFrame(step);
      else {
        replay.current = null;
        setReplaying(false);
        commit(fitted, before);
      }
    };
    replay.current = requestAnimationFrame(step);
  };

  const make = () => {
    if (!strokes.length) return;
    if (addTo) {
      const fromPad = ([px, py]: number[]): [number, number] => [(px! - size[0] / 2) / unit, -(py! - size[1] / 2) / unit];
      void addDrawing(addTo.key, strokes.map((s) => s.points.map(fromPad)));
      closeDraw();
      return;
    }
    const replaceKey = drawFor?.replaceKey;
    void generate(
      strokes.map((s, i) => ({ id: `s${i + 1}`, points: s.points })),
      size,
      { replaceKey, hint: drawFor?.hint },
    );
    if (!replaceKey) {
      setStrokes([]);
      setHistory([]);
      setRedoStack([]);
      localStorage.removeItem(DRAFT_KEY);
    }
  };

  return (
    <div className="pad-overlay" role="dialog" aria-label="Drawing pad">
      <div className="pad-card">
        <header className="pad-head">
          <div>
            <h1>{addTo ? `Draw on your ${addTo.title.toLowerCase() || "object"}` : editing ? "Redraw it" : hasObjects ? "Draw another object" : "Draw anything"}</h1>
            <p>
              {addTo
                ? "Your drawing is underneath. Add wheels, leaves, a hat… only the new lines are built and attached."
                : editing
                  ? "Change your lines, then rebuild."
                  : "A plane, a teapot, a creature, a chair… Blender builds it from your lines."}
            </p>
          </div>
          {hasObjects ? (
            <button type="button" className="icon-btn" onClick={closeDraw} aria-label="Close drawing pad" title="Close (Esc)">
              <Icon name="close" />
            </button>
          ) : null}
        </header>
        <div className="pad-surface" ref={wrap}>
          <canvas
            ref={canvas}
            className={`pad-canvas tool-${tool}`}
            style={{ width: size[0], height: size[1] }}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
          />
          {!strokes.length && !replaying && !addTo ? (
            <div className="pad-empty" aria-hidden="true">
              <Icon name="pencil" size={28} />
              <span>Draw here with a mouse, finger or pen</span>
            </div>
          ) : null}
        </div>
        <footer className="pad-foot">
          <div className="pad-tools" role="toolbar" aria-label="Drawing tools">
            <button type="button" className={`tool ${tool === "pen" ? "on" : ""}`} onClick={() => setTool("pen")} title="Pen (P)" aria-pressed={tool === "pen"}>
              <Icon name="pencil" />
            </button>
            <button type="button" className={`tool ${tool === "eraser" ? "on" : ""}`} onClick={() => setTool("eraser")} title="Eraser: wipes whole strokes (E)" aria-pressed={tool === "eraser"}>
              <Icon name="eraser" />
            </button>
            <span className="divider" />
            <button type="button" className="tool" onClick={undo} disabled={!history.length} title="Undo (⌘Z)">
              <Icon name="undo" />
            </button>
            <button type="button" className="tool" onClick={redo} disabled={!redoStack.length} title="Redo (⇧⌘Z)">
              <Icon name="redo" />
            </button>
            <button type="button" className="tool" onClick={clear} disabled={!strokes.length} title="Clear">
              <Icon name="trash" />
            </button>
          </div>
          {addTo ? (
            <div className="pad-samples">
              <span>Draw where it goes. Faint lines are your original drawing.</span>
            </div>
          ) : (
            <div className="pad-samples">
              <span>or try</span>
              {SAMPLES.map((s) => (
                <button key={s.id} type="button" className="sample" onClick={() => void loadSample(s.id)} disabled={replaying} title={s.label}>
                  <span aria-hidden="true">{s.emoji}</span> {s.label}
                </button>
              ))}
            </div>
          )}
          <button type="button" className="primary make" onClick={make} disabled={!strokes.length || replaying}>
            <Icon name={addTo ? "plus" : "cube"} />
            {addTo ? "Add to model" : editing ? "Rebuild in 3D" : "Make it 3D"}
          </button>
        </footer>
      </div>
    </div>
  );
}
