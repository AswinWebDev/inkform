/**
 * What hands mode shows: the hands as outlines with a bright fingertip cursor, on a layer above
 * every toolbar, panel and OpenUI control (nothing can hide a hand), and a small status bar. The
 * camera picture itself is never shown, so screenshots and recordings never show a face.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../ui/Icon.tsx";
import { isDebug, onHandsFrame, startHands, stopHands, toggleHands, useHands, type HandsFrame } from "./controller.ts";
import { PINCH } from "./gestures.ts";
import { SIGN } from "./signs.ts";
import { FINGERS, handScale, lm, PALM, type Landmarks, type Pt } from "./geometry.ts";

const INK = "29, 27, 25";
const ACCENT = "#ff5b2e";

function traceHand(c: CanvasRenderingContext2D, hand: Landmarks) {
  c.beginPath();
  PALM.forEach((i, n) => (n ? c.lineTo(lm(hand, i).x, lm(hand, i).y) : c.moveTo(lm(hand, i).x, lm(hand, i).y)));
  c.closePath();
  for (const chain of FINGERS) {
    c.moveTo(lm(hand, chain[0]).x, lm(hand, chain[0]).y);
    for (let j = 1; j < 4; j++) c.lineTo(lm(hand, chain[j]!).x, lm(hand, chain[j]!).y);
  }
}

function drawHand(c: CanvasRenderingContext2D, hand: Landmarks, active: boolean) {
  const s = handScale(hand);
  c.save();
  c.lineJoin = "round";
  c.lineCap = "round";
  // a soft light body with an ink outline: readable on paper and over the 3D scene
  traceHand(c, hand);
  c.strokeStyle = `rgba(${INK}, ${active ? 0.5 : 0.36})`;
  c.lineWidth = s * 0.2 + 3;
  c.stroke();
  traceHand(c, hand);
  c.strokeStyle = "rgba(255, 253, 248, 0.82)";
  c.lineWidth = s * 0.2;
  c.stroke();
  c.restore();
}

function ring(c: CanvasRenderingContext2D, p: Pt, r: number, k: number, color: string, width: number) {
  c.beginPath();
  c.arc(p.x, p.y, r, -Math.PI / 2, -Math.PI / 2 + k * Math.PI * 2);
  c.strokeStyle = color;
  c.lineWidth = width;
  c.stroke();
}

function roundRect(c: CanvasRenderingContext2D, r: DOMRect, pad: number) {
  c.beginPath();
  c.roundRect(r.left - pad, r.top - pad, r.width + pad * 2, r.height + pad * 2, 10);
}

/** A rounded label with an optional progress ring at its left, centred on (x, y). */
function chip(c: CanvasRenderingContext2D, x: number, y: number, text: string, k: number | null, strong: boolean) {
  c.save();
  c.font = "600 13px system-ui, -apple-system, Segoe UI, sans-serif";
  const ringW = k === null ? 0 : 22;
  const w = c.measureText(text).width + 22 + ringW,
    h = 28;
  const left = x - w / 2,
    top = y - h / 2;
  c.beginPath();
  c.roundRect(left, top, w, h, 14);
  c.fillStyle = strong ? ACCENT : "rgba(255, 253, 248, 0.96)";
  c.shadowColor = "rgba(40, 30, 15, 0.25)";
  c.shadowBlur = 10;
  c.fill();
  c.shadowBlur = 0;
  c.lineWidth = 1;
  c.strokeStyle = strong ? ACCENT : `rgba(${INK}, 0.18)`;
  c.stroke();
  if (k !== null) {
    const cx = left + 16,
      cy = y;
    ring(c, { x: cx, y: cy }, 7, 1, `rgba(${INK}, 0.18)`, 3);
    ring(c, { x: cx, y: cy }, 7, k, ACCENT, 3);
  }
  c.fillStyle = strong ? "#fffdf8" : `rgb(${INK})`;
  c.textBaseline = "middle";
  c.fillText(text, left + 11 + ringW, y + 0.5);
  c.restore();
}

const FINGERS_ICON = ["✊", "☝", "✌", "3", "4"];

function paint(c: CanvasRenderingContext2D, f: HandsFrame, now: number) {
  for (const h of f.hands) {
    const cur = f.cursors.find((x) => x.id === h.id);
    drawHand(c, h.lm, !!cur?.pressing || !!cur?.zooming);
  }
  // a press just happened: the button flashes
  if (f.flash && now - f.flash.at < 320) {
    const k = (now - f.flash.at) / 320;
    c.save();
    c.globalAlpha = 1 - k;
    roundRect(c, f.flash.el.getBoundingClientRect(), 3 + k * 8);
    c.strokeStyle = ACCENT;
    c.lineWidth = 3;
    c.stroke();
    c.restore();
  }
  // a finger sign being held: what it will pick, filling; then, for a moment, what it picked
  // just above the fingertips, where the eye already is (clear of the screen's top edge)
  const above = (id: number, fallback: Pt): Pt => {
    const h = f.hands.find((x) => x.id === id);
    const top = h ? Math.min(...h.lm.map((p) => p.y)) : fallback.y - 120;
    return { x: fallback.x, y: Math.max(22, top - 30) };
  };
  for (const s of f.signs) {
    const p = above(s.id, s.at);
    chip(c, p.x, p.y, `${FINGERS_ICON[s.count] ?? s.count} ${s.label}`, s.k, false);
  }
  if (f.picked) {
    const t = (now - f.picked.t) / 900;
    const p = above(f.picked.id, f.picked.at);
    c.save();
    c.globalAlpha = Math.min(1, 2.5 * (1 - t));
    chip(c, p.x, p.y - t * 16, f.picked.label, null, true);
    c.restore();
  }
  if (isDebug()) {
    for (const r of f.readings) {
      const p = r.pinch;
      const text = `gap ${p.gap.toFixed(2)}${p.in3d ? " 3D" : " 2D"} · ${p.closed ? "PINCH" : p.gap < PINCH.close ? "closing" : "open"}${p.fist ? " · fist" : ""} · ${r.count} up`;
      chip(c, r.at.x, r.at.y + 70, text, null, p.closed);
      // the thumb (folded in at SIGN.thumbAcross or more) and what the finger sign is doing, or why it is not read
      const thumb = Number.isFinite(r.thumb) ? r.thumb.toFixed(2) : "edge-on";
      chip(c, r.at.x, r.at.y + 104, `thumb ${thumb} ${r.thumb >= SIGN.thumbAcross ? "in" : "out"} · sign: ${r.sign || "-"}`, null, false);
    }
  }
  for (const cur of f.cursors) {
    c.save();
    // holding still on a button: a ring fills round the fingertip and round the button
    if (cur.dwell > 0 && cur.dwellTarget?.el) {
      ring(c, cur.tip, 17, 1, `rgba(${INK}, 0.18)`, 3.5);
      ring(c, cur.tip, 17, cur.dwell, ACCENT, 3.5);
      const r = (cur.dwellTarget.el as Element).getBoundingClientRect();
      if (cur.dwellTarget.kind !== "scene" && r.width < innerWidth * 0.6) {
        roundRect(c, r, 3);
        c.strokeStyle = `rgba(255, 91, 46, ${0.25 + cur.dwell * 0.6})`;
        c.lineWidth = 2 + cur.dwell * 1.5;
        c.stroke();
      }
    }
    // the cursor: a bright point, filled when the pinch is closed
    const closed = cur.closed;
    c.beginPath();
    c.arc(cur.p.x, cur.p.y, closed ? 6.5 : 7.5, 0, Math.PI * 2);
    c.fillStyle = closed ? ACCENT : "#fffdf8";
    c.shadowColor = "rgba(255, 91, 46, 0.9)";
    c.shadowBlur = 12;
    c.fill();
    c.shadowBlur = 0;
    c.lineWidth = 2.5;
    c.strokeStyle = closed ? "#fffdf8" : ACCENT;
    c.stroke();
    c.restore();
  }
}

function Overlay() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const c = canvas.getContext("2d")!;
    const clear = () => c.clearRect(0, 0, canvas.width, canvas.height);
    return onHandsFrame((f) => {
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(innerWidth * dpr),
        h = Math.round(innerHeight * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      c.setTransform(1, 0, 0, 1, 0, 0);
      clear();
      if (!f) return;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      paint(c, f, performance.now());
    });
  }, []);
  return <canvas ref={ref} className="hands-layer" aria-hidden="true" />;
}

const HINT = "Pinch to draw or drag · hold your fingertip still on a button to press it · hold up fingers, thumb in, for tools (☝ pen, ✌ eraser) · two hands pinch to zoom, turn and tilt";

/** How long the how-to line stays before the bar shrinks to a small pill (ms). */
const HINT_MS = 6000;

function StatusBar() {
  const { status, message, sim, info } = useHands();
  // the full how-to while hands are new; then a small pill that covers nothing
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    if (status !== "on") return setExpanded(true);
    const t = setTimeout(() => setExpanded(false), HINT_MS);
    return () => clearTimeout(t);
  }, [status]);
  if (status === "off" && !message) return null;
  const problem = status === "denied" || status === "unavailable" || status === "error";
  return (
    <div className={`hands-bar${problem ? " problem" : ""}${status === "on" && !expanded ? " compact" : ""}`} role="status" aria-live="polite" title={status === "on" ? HINT : undefined}>
      <Icon name="hand" size={16} />
      <span className="hands-bar-text">
        {status === "on" ? (
          <>
            <strong>{sim ? "Simulated hands" : "Hands on"}</strong>
            {expanded ? <span className="hands-bar-hint">{HINT}</span> : null}
            {expanded && info && !sim ? <span className="hands-bar-info">{info}</span> : null}
          </>
        ) : (
          message
        )}
      </span>
      {problem ? (
        <button type="button" className="tool small" onClick={() => void startHands()}>
          <span className="label">Try again</span>
        </button>
      ) : null}
      <button
        type="button"
        className="tool small"
        onClick={() => (status === "off" || problem ? useHands.setState({ status: "off", message: "" }) : stopHands())}
        aria-label={status === "on" || status === "starting" ? "Turn hands off" : "Close"}
        title={status === "on" || status === "starting" ? "Turn hands off" : "Close"}
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}

/** The layer and the status bar, mounted once at the top of the app (above the draw pad and menus). */
export function HandsLayer() {
  const status = useHands((s) => s.status);
  // the camera never outlives the app
  useEffect(() => () => stopHands(), []);
  return createPortal(
    <>
      <StatusBar />
      {status === "on" ? <Overlay /> : null}
    </>,
    document.body,
  );
}

/** "Use hands" in the top bar. */
export function HandsButton() {
  const status = useHands((s) => s.status);
  const on = status === "on" || status === "starting";
  return (
    <button
      type="button"
      className={`tool ${on ? "on" : ""}`}
      onClick={toggleHands}
      aria-pressed={on}
      title={on ? "Turn hands off (the mouse keeps working)" : "Use hands: draw, pick and press with your hands, through the webcam. Nothing leaves this device."}
    >
      <Icon name="hand" />
      <span className="label">{on ? "Hands on" : "Use hands"}</span>
    </button>
  );
}
