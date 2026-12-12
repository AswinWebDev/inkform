const PATHS: Record<string, string> = {
  "shape-line": "M5 19L19 5",
  "shape-rect": "M4 6h16v12H4z",
  "shape-roundrect": "M8 5h8a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V9a4 4 0 0 1 4-4z",
  "shape-ellipse": "M12 18c4.4 0 8-2.7 8-6s-3.6-6-8-6-8 2.7-8 6 3.6 6 8 6z",
  "shape-triangle": "M12 4l9 16H3z",
  "shape-polygon": "M12 3l8 6-3 11H7L4 9z",
  "shape-diamond": "M12 3l8 9-8 9-8-9z",
  "shape-star": "M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z",
  "shape-heart": "M12 20s-7-4.5-8.5-9A4.6 4.6 0 0 1 12 7a4.6 4.6 0 0 1 8.5 4c-1.5 4.5-8.5 9-8.5 9z",
  photo: "M4 6h16v12H4zM4 15l4.5-4.5 4 4L15 12l5 5M15.5 9.5h.01",
  pick: "M4 4h3M10 4h4M17 4h3v3M20 10v2M4 7v3M4 13v3M4 19v1h3M10 20h2M14 14l6 2.2-2.8 1-1 2.8z",
  pencil: "M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20zM13.5 7.5l3 3",
  eraser: "M8.5 20H20M5.6 15.4l8.5-8.5a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L11 20H8.3l-2.7-2.7a1.3 1.3 0 0 1 0-1.9z",
  undo: "M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
  redo: "M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3",
  sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z",
  arrow: "M5 12h14M13 6l6 6-6 6",
  sliders: "M4 7h10M18 7h2M4 17h4M12 17h8M14 5v4M8 15v4",
  dot: "M12 12h.01",
  plus: "M12 5v14M5 12h14",
  rotl: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5",
  rotr: "M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5",
  copy: "M9 9h10v10H9zM5 15V5h10",
  download: "M12 4v11M7 10l5 5 5-5M5 20h14",
  share: "M18 8a3 3 0 1 0-2.8-4M6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.6 13.5l6.8 4M15.4 6.5l-6.8 4",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  close: "M6 6l12 12M18 6L6 18",
  check: "M5 12.5l4.5 4.5L19 7",
  cube: "M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zM12 12l8-4.5M12 12v9M12 12L4 7.5",
  redraw: "M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20zM20 20h-6",
  grow: "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7",
  shrink: "M14 10l7-7M14 10h6M14 10V4M10 14l-7 7M10 14H4M10 14v6",
  blender: "M12 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 13l9-7M7 4h6M12 19a6 6 0 1 0 0-12",
  help: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17h.01",
  move: "M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3",
  eyeoff: "M3 3l18 18M10.6 5.1A9.9 9.9 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2",
  mirror: "M12 3v18M8 7L3 12l5 5V7zM16 7l5 5-5 5V7z",
  match: "M4 6h7v12H4zM15 6h5v12h-5M11 12h4M13 10l2 2-2 2",
  frame: "M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M9 9h6v6H9z",
  zoomin: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM20 20l-4.8-4.8M10.5 7.8v5.4M7.8 10.5h5.4",
  zoomout: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM20 20l-4.8-4.8M7.8 10.5h5.4",
  restart: "M4 12a8 8 0 1 0 2.5-5.8M4 4v4h4",
  focus: "M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4",
  sidebar: "M4 5h16v14H4zM9 5v14",
  chevl: "M15 6l-6 6 6 6",
  chevr: "M9 6l6 6-6 6",
  chevd: "M6 9l6 6 6-6",
  wand: "M4 20l10-10M14 6l1-3 1 3 3 1-3 1-1 3-1-3-3-1 3-1zM18.5 12.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z",
  play: "M8 5.5v13l10.5-6.5L8 5.5z",
  pause: "M8 5v14M16 5v14",
  hand: "M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11.5v-7a1.5 1.5 0 0 1 3 0V12M14 11V6.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-2.7L3 15.2a1.6 1.6 0 0 1 2.6-1.9L8 15",
};

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const d = PATHS[name] ?? PATHS.dot!;
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function Spinner({ size = 16 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-label="Working" />;
}
