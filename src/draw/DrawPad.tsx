import { getStroke } from "perfect-freehand";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { normalizeStrokes } from "../../shared/geometry.ts";
import { useHands } from "../hands/controller.ts";
import { registerSigns, registerSurface } from "../hands/dom.ts";
import { addDrawing, closeDraw, generate, getObject, useStore, type RawStroke } from "../state/store.ts";
import { Icon } from "../ui/Icon.tsx";
import { ScrollRow } from "../ui/ScrollRow.tsx";
import type { FigureStroke } from "./photo/figure.ts";
import { fitImage, padToImage, segmentItem, type Pt as ImgPt, type Rect, type Segment } from "./photo/segment.ts";
import { dragBox, polygonPoints, SHAPE_TOOLS, shapePoints, translatePoints, type Pt, type ShapeTool } from "./shapes.ts";

type Tool = "pen" | "eraser" | "move" | "pick" | ShapeTool;
const DRAFT_KEY = "inkform.draft.v1";
const SHAPE_IDS = new Set<string>(SHAPE_TOOLS.map((t) => t.id));
const isShape = (t: Tool): t is ShapeTool => SHAPE_IDS.has(t);

/** Finger signs on the pad (hands mode): hold up one finger for the pen, two for the eraser, three to move a line. */
const PAD_SIGNS: Record<number, { tool: Tool; label: string; button: string }> = {
  1: { tool: "pen", label: "Pen", button: "Pen (P)" },
  2: { tool: "eraser", label: "Eraser", button: "Eraser: wipes whole strokes (E)" },
  3: { tool: "move", label: "Move a line", button: "Move a line or shape (M)" },
};

/**
 * One input to the pad, from a mouse, pen, finger or hand: a point in pad pixels. The pointer
 * handlers and hands mode (src/hands) both feed onDown / onMove / onUp with these.
 */
interface PadInput {
  x: number;
  y: number;
  pressure: number;
  /** 5: a pen's eraser end */
  button?: number;
  shift?: boolean;
  alt?: boolean;
  /** points the browser coalesced since the last move (pen and mouse), oldest first */
  extra?: PadInput[];
}

const SAMPLES = [
  { id: "plane", label: "Twin-fin plane", emoji: "✈️" },
  { id: "teapot", label: "Loop-handle teapot", emoji: "🫖" },
  { id: "lamp", label: "Table lamp", emoji: "💡" },
];

/** A loaded photo: the downscaled pixels live in an offscreen canvas. */
interface Photo {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  opacity: number;
  visible: boolean;
}
/** Loads the pose detector ahead of the first pick (a few MB, fetched once from this app). */
function warmPose() {
  void import("./photo/pose.ts").then((m) => m.warmPose()).catch(() => {});
}

/** what was picked out of the photo, waiting for "Use it" */
interface Pick {
  seg: Segment;
  /** the dragged box, image pixels */
  box: Rect;
  /** a person or character found there: one stroke per body part (undefined while looking) */
  figure?: FigureStroke[] | null;
}

/** The lines a pick adds to the drawing (image pixels), with names for a figure's body parts. */
function pickLoops(pick: Pick, withInner: boolean, asFigure: boolean): { points: ImgPt[]; closed: boolean; label?: string; width?: number }[] {
  if (asFigure && pick.figure) return pick.figure;
  return [...(pick.seg.pieces ?? [pick.seg.outline]), ...pick.seg.holes, ...(withInner ? pick.seg.inner : [])].map((points) => ({ points, closed: true }));
}

// the photo survives closing and reopening the pad (memory only, never localStorage)
let keptPhoto: Photo | null = null;
let keptCrop: string | null = null;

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

/** Shape strokes are drawn as crisp lines (exact corners). */
function linePath(points: number[][]): Path2D {
  const path = new Path2D();
  points.forEach((p, i) => (i ? path.lineTo(p[0]!, p[1]!) : path.moveTo(p[0]!, p[1]!)));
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

/** Loads an image file, downscaled so its long side is at most 1600 px. */
async function loadPhoto(file: File): Promise<Photo> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    await img.decode();
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * k));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * k));
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return { canvas, width: canvas.width, height: canvas.height, opacity: 0.55, visible: true };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The picked item's crop as a JPEG data URL (long side <= 1024 px, about 400 KB at most). */
function cropJpeg(photo: Photo, box: Rect): string {
  const m = Math.max(box.w, box.h) * 0.06;
  const x = Math.max(0, box.x - m);
  const y = Math.max(0, box.y - m);
  const w = Math.min(photo.width, box.x + box.w + m) - x;
  const h = Math.min(photo.height, box.y + box.h + m) - y;
  for (const [side, q] of [
    [1024, 0.85],
    [800, 0.78],
    [640, 0.7],
  ] as const) {
    const k = Math.min(1, side / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(photo.canvas, x, y, w, h, 0, 0, c.width, c.height);
    const url = c.toDataURL("image/jpeg", q);
    if (url.length < 540_000) return url;
  }
  return "";
}

export function DrawPad() {
  const drawFor = useStore((s) => s.drawFor);
  const hasObjects = useStore((s) => s.objects.length > 0);
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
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
  const shaping = useRef<{ a: Pt; b: Pt; square: boolean; center: boolean } | null>(null);
  const moving = useRef<{ index: number; from: Pt; base: number[][]; before: RawStroke[]; moved: boolean } | null>(null);
  const picking = useRef<{ a: Pt; b: Pt } | null>(null);
  const hover = useRef<Pt | null>(null);
  const [corners, setCorners] = useState<Pt[]>([]);
  const replay = useRef<number | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [photo, setPhoto] = useState<Photo | null>(() => (drawFor?.addTo ? null : keptPhoto));
  const [crop, setCrop] = useState<string | null>(() => (drawFor?.addTo ? null : keptCrop));
  const [pick, setPick] = useState<Pick | null>(null);
  const [withInner, setWithInner] = useState(false);
  const [asFigure, setAsFigure] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const editing = !!drawFor?.replaceKey;
  const penSize = Math.max(3.2, Math.min(size[0], size[1]) / 150);
  // drawing units -> pad pixels for the underlay (and back for the new lines)
  const unit = Math.min(size[0], size[1]) / 2.7;
  const toPad = useCallback(([x, y]: number[]) => [size[0] / 2 + x! * unit, size[1] / 2 - y! * unit], [size, unit]);
  const place = useMemo(() => (photo ? fitImage(photo, size) : null), [photo, size]);
  const imgToPad = useCallback(
    ([x, y]: Pt): Pt => (place && photo ? [Math.round((place.x + (x * place.w) / photo.width) * 10) / 10, Math.round((place.y + (y * place.h) / photo.height) * 10) / 10] : [x, y]),
    [place, photo],
  );

  useEffect(() => {
    if (!addTo) keptPhoto = photo;
  }, [photo, addTo]);
  useEffect(() => {
    if (!addTo) keptCrop = crop;
  }, [crop, addTo]);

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
      if (photo?.visible && place) {
        ctx.globalAlpha = photo.opacity;
        ctx.drawImage(photo.canvas, place.x, place.y, place.w, place.h);
        ctx.globalAlpha = 1;
      }
      if (underlay.length) {
        ctx.fillStyle = "#cdbfa8";
        for (const pts of underlay) ctx.fill(strokePath(pts.map(toPad), penSize * 0.8));
      }
      ctx.fillStyle = "#1d1b19";
      ctx.strokeStyle = "#1d1b19";
      ctx.lineWidth = penSize * 0.85;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      const paint = (s: RawStroke) => (s.shape ? ctx.stroke(linePath(s.points)) : ctx.fill(strokePath(s.points, penSize)));
      for (const s of list) paint(s);
      if (live) paint(live);
      // polygon being clicked out
      if (corners.length) {
        const pts = hover.current ? [...corners, hover.current] : corners;
        ctx.save();
        ctx.stroke(linePath(pts));
        ctx.fillStyle = "#ff5a36";
        ctx.beginPath();
        ctx.arc(corners[0]![0], corners[0]![1], 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      // picking: the dragged box, then the found outline
      const pb = picking.current;
      if (pb) {
        const b = dragBox(pb.a, pb.b);
        ctx.save();
        ctx.setLineDash([6, 5]);
        ctx.strokeStyle = "#ff5a36";
        ctx.lineWidth = 2;
        ctx.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
        ctx.restore();
      }
      if (pick) {
        ctx.save();
        ctx.strokeStyle = "#ff5a36";
        ctx.lineWidth = Math.max(2, penSize * 0.7);
        for (const loop of pickLoops(pick, withInner, asFigure)) {
          const pts = loop.points.map(imgToPad);
          ctx.stroke(linePath(loop.closed ? [...pts, pts[0]!] : pts));
        }
        ctx.restore();
      }
    },
    [size, penSize, underlay, toPad, photo, place, corners, pick, withInner, asFigure, imgToPad],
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

  /** A point at client coordinates, in pad pixels. */
  const atClient = (clientX: number, clientY: number, pressure = 0.5): PadInput => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: Math.round((clientX - r.left) * 10) / 10, y: Math.round((clientY - r.top) * 10) / 10, pressure };
  };
  const fromEvent = (e: React.PointerEvent | PointerEvent): PadInput => ({
    ...atClient(e.clientX, e.clientY, e.pointerType === "pen" ? e.pressure || 0.5 : 0.5),
    button: e.button,
    shift: e.shiftKey,
    alt: e.altKey,
  });
  const point = (i: PadInput): number[] => [i.x, i.y, i.pressure];
  const xy = (p: number[]): Pt => [p[0]!, p[1]!];
  const newId = () => `s${Date.now()}${Math.floor(Math.random() * 1000)}`;

  const eraseAt = (p: number[]) => {
    const radius = Math.max(10, penSize * 3);
    setStrokes((list) => {
      const keep = list.filter((s) => distToStroke([p[0]!, p[1]!], s) > radius);
      if (keep.length !== list.length && erasing.current) erasing.current.removed = true;
      return keep;
    });
  };

  const finishPolygon = (list: Pt[] = corners) => {
    const pts = polygonPoints(list);
    setCorners([]);
    hover.current = null;
    if (pts) commit([...strokes, { id: newId(), points: pts, shape: "polygon" }], strokes);
    else draw(strokes);
  };

  const choose = (t: Tool) => {
    if (t !== "polygon" && corners.length) finishPolygon();
    if (t !== "pick") setPick(null);
    else warmPose();
    setTool(t);
  };

  const runPick = (padBox: { x0: number; y0: number; x1: number; y1: number }) => {
    if (!photo || !place) return;
    const box = padToImage({ x: padBox.x0, y: padBox.y0, w: padBox.x1 - padBox.x0, h: padBox.y1 - padBox.y0 }, place, photo);
    if (box.w < 8 || box.h < 8) {
      setNotice("Drag a box around the thing you want.");
      return;
    }
    const data = photo.canvas.getContext("2d")!.getImageData(0, 0, photo.width, photo.height);
    const seg = segmentItem({ width: data.width, height: data.height, data: data.data }, box);
    if (!seg) {
      setNotice("I couldn't find one thing in that box. Try a tighter box around it.");
      return;
    }
    setNotice(null);
    setPick({ seg, box });
    // a person or character: their joints give one stroke per body part (head, arms, legs, ...)
    const canvasNow = photo.canvas;
    void import("./photo/pose.ts")
      .then(({ findFigure }) => findFigure(canvasNow, box, seg.mask))
      .catch((err) => {
        console.warn("[pose]", err);
        return null;
      })
      .then((figure) => setPick((p) => (p && p.box === box ? { ...p, figure } : p)));
  };

  const usePick = () => {
    if (!pick || !photo) return;
    // image pixels -> pad pixels, for a limb's thickness
    const k = place ? place.w / photo.width : 1;
    const added: RawStroke[] = pickLoops(pick, withInner, asFigure).map((loop) => {
      const pts = loop.points.map(imgToPad);
      return {
        id: newId(),
        points: (loop.closed ? [...pts, pts[0]!] : pts).map(([x, y]) => [x, y, 0.5]),
        ...(loop.label ? { label: loop.label } : {}),
        ...(loop.width ? { width: Math.round(loop.width * k * 10) / 10 } : {}),
      };
    });
    commit([...strokes, ...added], strokes);
    setCrop(cropJpeg(photo, pick.box) || null);
    setPick(null);
    setPhoto({ ...photo, opacity: Math.min(photo.opacity, 0.35) });
    setTool("pen");
  };

  const onDown = (e: PadInput) => {
    if (replaying) return;
    const p = point(e);
    if (tool === "eraser" || e.button === 5) {
      erasing.current = { removed: false, before: strokes };
      eraseAt(p);
      return;
    }
    if (tool === "move") {
      let best = -1;
      let bd = Math.max(12, penSize * 3);
      strokes.forEach((s, i) => {
        const d = distToStroke(xy(p), s);
        if (d < bd) (bd = d), (best = i);
      });
      if (best >= 0) moving.current = { index: best, from: xy(p), base: strokes[best]!.points, before: strokes, moved: false };
      return;
    }
    if (tool === "polygon") {
      const q = xy(p);
      const last = corners[corners.length - 1];
      if (corners.length >= 3 && Math.hypot(q[0] - corners[0]![0], q[1] - corners[0]![1]) <= 12) return finishPolygon();
      if (last && Math.hypot(q[0] - last[0], q[1] - last[1]) < 3) return;
      setCorners([...corners, q]);
      return;
    }
    if (tool === "pick") {
      if (!photo) return;
      setPick(null);
      picking.current = { a: xy(p), b: xy(p) };
      return;
    }
    if (isShape(tool)) {
      shaping.current = { a: xy(p), b: xy(p), square: !!e.shift, center: !!e.alt };
      return;
    }
    current.current = { id: newId(), points: [p] };
    draw(strokes, current.current);
  };

  const shapePreview = (): RawStroke | null => {
    const s = shaping.current;
    if (!s || !isShape(tool) || tool === "polygon") return null;
    const pts = shapePoints(tool, s.a, s.b, { square: s.square, fromCenter: s.center });
    return pts ? { id: "preview", points: pts, shape: tool } : null;
  };

  const onMove = (e: PadInput) => {
    if (erasing.current) {
      eraseAt(point(e));
      return;
    }
    const p = point(e);
    if (moving.current) {
      const m = moving.current;
      const [dx, dy] = [p[0]! - m.from[0], p[1]! - m.from[1]];
      m.moved = m.moved || Math.hypot(dx, dy) > 1;
      setStrokes((list) => list.map((s, i) => (i === m.index ? { ...s, points: translatePoints(m.base, dx, dy) } : s)));
      return;
    }
    if (tool === "polygon" && corners.length) {
      hover.current = xy(p);
      draw(strokes);
      return;
    }
    if (picking.current) {
      picking.current.b = xy(p);
      draw(strokes);
      return;
    }
    if (shaping.current) {
      Object.assign(shaping.current, { b: xy(p), square: !!e.shift, center: !!e.alt });
      draw(strokes, shapePreview());
      return;
    }
    const s = current.current;
    if (!s) return;
    for (const ev of e.extra?.length ? e.extra : [e]) s.points.push(point(ev));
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
    if (moving.current) {
      const m = moving.current;
      moving.current = null;
      if (m.moved) {
        setHistory((h) => [...h.slice(-80), m.before]);
        setRedoStack([]);
      }
      return;
    }
    if (picking.current) {
      const { a, b } = picking.current;
      picking.current = null;
      draw(strokes);
      runPick(dragBox(a, b));
      return;
    }
    if (shaping.current) {
      const made = shapePreview();
      shaping.current = null;
      if (made) commit([...strokes, { ...made, id: newId() }], strokes);
      else draw(strokes);
      return;
    }
    const s = current.current;
    current.current = null;
    if (!s) return;
    if (s.points.length === 1) s.points.push([s.points[0]![0]! + 0.6, s.points[0]![1]! + 0.6, s.points[0]![2]!]);
    commit([...strokes, s], strokes);
  };

  const undo = () => {
    if (corners.length) return setCorners(corners.slice(0, -1));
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
    setCrop(null);
  };

  const onPhotoFile = async (file: File | undefined) => {
    if (!file) return;
    if (!/^image\/(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.type)) {
      setNotice("That file isn't a photo I can read (PNG, JPEG, WebP).");
      return;
    }
    try {
      const p = await loadPhoto(file);
      setPhoto(p);
      setPick(null);
      setCrop(null);
      setNotice("Drag a box around the thing you want to make 3D.");
      setTool("pick");
      warmPose();
    } catch {
      setNotice("I couldn't open that photo.");
    }
  };
  const removePhoto = () => {
    setPhoto(null);
    setPick(null);
    setCrop(null);
    setNotice(null);
    if (tool === "pick") setTool("pen");
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const handled = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (mod && key === "z") {
        handled();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (mod || e.altKey) return;
      if (e.key === "Enter" && corners.length) return handled(), finishPolygon();
      if (e.key === "Escape") {
        if (corners.length) return handled(), setCorners([]), (hover.current = null);
        if (pick) return handled(), setPick(null);
        if (hasObjects) closeDraw();
        return;
      }
      const shape = SHAPE_TOOLS.find((t) => t.key === key);
      if (shape) return handled(), choose(shape.id);
      if (key === "e") return handled(), choose("eraser");
      if (key === "p" || key === "b") return handled(), choose("pen");
      if (key === "m") return handled(), choose("move");
      if (key === "i" && photo) return handled(), choose("pick");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  // hands mode: a pinch is the pen. The hand gets the same onDown / onMove / onUp as the pointer
  // (constant pressure, like a mouse); a pinch held still finishes a polygon.
  const handsOn = useHands((s) => s.status === "on");
  const atClientRef = useRef(atClient);
  atClientRef.current = atClient;
  const forHands = useRef({ onDown, onMove, onUp, hold: () => {}, tool, choose });
  forHands.current = {
    onDown,
    onMove,
    onUp,
    hold: () => {
      if (tool === "polygon" && corners.length >= 3) finishPolygon();
    },
    tool,
    choose,
  };
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    return registerSurface({
      el,
      down: (p) => forHands.current.onDown(atClientRef.current(p.x, p.y)),
      move: (p) => forHands.current.onMove(atClientRef.current(p.x, p.y)),
      up: () => forHands.current.onUp(),
      hold: () => forHands.current.hold(),
    });
  }, []);
  // finger signs pick the pen, eraser or line mover while the pad is open
  useEffect(
    () =>
      registerSigns({
        label: (count) => PAD_SIGNS[count]?.label ?? null,
        current: () => Number(Object.keys(PAD_SIGNS).find((k) => PAD_SIGNS[Number(k)]!.tool === forHands.current.tool) ?? NaN) || null,
        apply: (count) => {
          const sign = PAD_SIGNS[count];
          if (sign) forHands.current.choose(sign.tool);
        },
        button: (count) => {
          const name = PAD_SIGNS[count]?.button;
          return name ? document.querySelector(`.pad-rail button[aria-label="${name}"]`) : null;
        },
      }),
    [],
  );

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
      strokes.map((s, i) => ({
        id: `s${i + 1}`,
        points: s.points,
        ...(s.shape ? { shape: s.shape } : {}),
        ...(s.label ? { label: s.label } : {}),
        ...(s.width ? { width: s.width } : {}),
      })),
      size,
      { replaceKey, hint: drawFor?.hint, photo: crop ?? undefined },
    );
    if (!replaceKey) {
      setStrokes([]);
      setHistory([]);
      setRedoStack([]);
      setCrop(null);
      localStorage.removeItem(DRAFT_KEY);
    }
  };

  const toolBtn = (id: Tool, icon: string, title: string) => (
    <button key={id} type="button" className={`tool ${tool === id ? "on" : ""}`} onClick={() => choose(id)} title={title} aria-label={title} aria-pressed={tool === id}>
      <Icon name={icon} />
    </button>
  );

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
                  : "Draw it, use shapes, or pick something out of a photo. Blender builds it from your lines."}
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
            onPointerDown={(e) => {
              if (replaying) return;
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                /* some pens and synthetic events have no capturable pointer; drawing still works */
              }
              onDown(fromEvent(e));
            }}
            onPointerMove={(e) => {
              const n = e.nativeEvent;
              const coalesced = typeof n.getCoalescedEvents === "function" ? n.getCoalescedEvents() : [];
              onMove({ ...fromEvent(e), extra: coalesced.map(fromEvent) });
            }}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            onDoubleClick={() => tool === "polygon" && corners.length >= 3 && finishPolygon()}
          />
          <ScrollRow wrapClassName="pad-rail-wrap" className="pad-rail" role="toolbar" aria-label="Drawing tools" active={tool}>
            {toolBtn("pen", "pencil", "Pen (P)")}
            {toolBtn("eraser", "eraser", "Eraser: wipes whole strokes (E)")}
            {toolBtn("move", "move", "Move a line or shape (M)")}
            <span className="rail-divider" />
            {SHAPE_TOOLS.map((t) => toolBtn(t.id, `shape-${t.id}`, `${t.label} (${t.key.toUpperCase()})`))}
            {!addTo ? (
              <>
                <span className="rail-divider" />
                <button type="button" className="tool" onClick={() => fileInput.current?.click()} title="Use a photo: pick a thing in it to make 3D" aria-label="Upload a photo">
                  <Icon name="photo" />
                </button>
                {photo ? toolBtn("pick", "pick", "Pick an item: drag a box around it (I)") : null}
              </>
            ) : null}
          </ScrollRow>
          <input
            ref={fileInput}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif"
            hidden
            onChange={(e) => {
              void onPhotoFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {photo ? (
            <div className="pad-photo-bar" role="group" aria-label="Photo">
              <Icon name="photo" size={16} />
              <input
                type="range"
                min={0.1}
                max={1}
                step={0.05}
                value={photo.opacity}
                onChange={(e) => setPhoto({ ...photo, opacity: Number(e.target.value) })}
                aria-label="Photo opacity"
                title="Photo opacity"
              />
              <button type="button" className="tool small" onClick={() => setPhoto({ ...photo, visible: !photo.visible })} title={photo.visible ? "Hide the photo" : "Show the photo"} aria-label={photo.visible ? "Hide the photo" : "Show the photo"}>
                <Icon name={photo.visible ? "eye" : "eyeoff"} size={16} />
              </button>
              <button type="button" className="tool small" onClick={removePhoto} title="Remove the photo" aria-label="Remove the photo">
                <Icon name="close" size={16} />
              </button>
              {crop ? <span className="pad-photo-note">The photo goes with your drawing</span> : null}
            </div>
          ) : null}
          {handsOn && tool === "polygon" && corners.length >= 3 ? (
            <button type="button" className="primary small pad-poly-done" onClick={() => finishPolygon()} title="Finish the polygon (or hold the pinch still)">
              <Icon name="check" /> Done
            </button>
          ) : null}
          {pick ? (
            <div className="pad-pick-card" role="dialog" aria-label="Picked item">
              <strong>Found it</strong>
              {pick.figure === undefined ? (
                <span className="pad-pick-note">Looking for a person or character…</span>
              ) : pick.figure ? (
                <label title="Builds a head, body, arms, legs and hat from the joints found in the photo">
                  <input type="checkbox" checked={asFigure} onChange={(e) => setAsFigure(e.target.checked)} /> Build as a figure ({pick.figure.length} parts)
                </label>
              ) : null}
              {pick.seg.inner.length && !(asFigure && pick.figure) ? (
                <label>
                  <input type="checkbox" checked={withInner} onChange={(e) => setWithInner(e.target.checked)} /> Inner shapes ({pick.seg.inner.length})
                </label>
              ) : null}
              <button type="button" className="tool" onClick={() => setPick(null)}>
                <span className="label">Try again</span>
              </button>
              <button type="button" className="primary small" onClick={usePick}>
                <Icon name="check" /> Use it
              </button>
            </div>
          ) : notice ? (
            <div className="pad-notice" role="status">
              {notice}
            </div>
          ) : null}
          {!strokes.length && !replaying && !addTo && !photo ? (
            <div className="pad-empty" aria-hidden="true">
              <Icon name="pencil" size={28} />
              <span>Draw here with a mouse, finger or pen</span>
              <span className="pad-empty-sub">or use the shapes on the left, or a photo</span>
            </div>
          ) : null}
        </div>
        <footer className="pad-foot">
          <div className="pad-tools" role="toolbar" aria-label="History">
            <button type="button" className="tool" onClick={undo} disabled={!history.length && !corners.length} title="Undo (⌘Z)">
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
