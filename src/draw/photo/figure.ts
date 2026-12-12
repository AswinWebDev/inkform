/**
 * A person or character in a photo, drawn as one stroke per body part from the joints a
 * pose detector found (MediaPipe's 33 pose landmarks, see ./pose.ts): a head, a torso,
 * a neck, arms and legs along their bones, hands, feet and whatever sits on top of the
 * head (a hat, hair). Each stroke carries its name, and limbs carry their thickness
 * measured across the picked item's silhouette, so the vision model builds one part per
 * body part instead of guessing parts from colour patches. Pure: image pixels in and out.
 */
import { chaikin, simplifyClosed, type ItemMask, type Pt } from "./segment.ts";

/** One landmark in image pixels; v = how sure the detector is that it is visible (0..1). */
export interface Joint {
  x: number;
  y: number;
  v: number;
}

export interface FigureStroke {
  /** what the stroke is ("head", "left arm", ...): becomes the stroke's label for the vision model */
  label: string;
  points: Pt[];
  closed: boolean;
  /** full thickness of a limb, image pixels */
  width?: number;
}

// MediaPipe pose landmark indices ("left" is the person's own left)
const NOSE = 0;
const L_EYE = 2;
const R_EYE = 5;
const L_EAR = 7;
const R_EAR = 8;
const MOUTH_L = 9;
const MOUTH_R = 10;
const L_SH = 11;
const R_SH = 12;
const L_EL = 13;
const R_EL = 14;
const L_WR = 15;
const R_WR = 16;
const L_PINKY = 17;
const R_PINKY = 18;
const L_INDEX = 19;
const R_INDEX = 20;
const L_HIP = 23;
const R_HIP = 24;
const L_KNEE = 25;
const R_KNEE = 26;
const L_ANK = 27;
const R_ANK = 28;
const L_HEEL = 29;
const R_HEEL = 30;
const L_FOOT = 31;
const R_FOOT = 32;

/** below this a joint is treated as unseen */
export const SEEN = 0.5;
export const TOP_LABEL = "on top of the head (hat or hair)";
export const BRIM_LABEL = "hat brim";
export const CROWN_LABEL = "hat crown";

const add = (a: Pt, b: Pt): Pt => [a[0] + b[0], a[1] + b[1]];
const sub = (a: Pt, b: Pt): Pt => [a[0] - b[0], a[1] - b[1]];
const mul = (a: Pt, k: number): Pt => [a[0] * k, a[1] * k];
const mid = (a: Pt, b: Pt): Pt => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const unit = (a: Pt): Pt => {
  const l = Math.hypot(a[0], a[1]) || 1;
  return [a[0] / l, a[1] / l];
};
/** a quarter turn of a direction */
const perp = (a: Pt): Pt => [-a[1], a[0]];
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const centroid = (pts: Pt[]): Pt => mul(pts.reduce(add, [0, 0] as Pt), 1 / Math.max(1, pts.length));
const r1 = (p: Pt): Pt => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10];

/** An ellipse around c with half-axes rx (across) and ry (along `up`). */
function ellipse(c: Pt, rx: number, ry: number, up: Pt = [0, -1], n = 28): Pt[] {
  const across = perp(up);
  const out: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push(r1(add(c, add(mul(across, rx * Math.cos(a)), mul(up, ry * Math.sin(a))))));
  }
  return out;
}

/** Evenly spaced points along a polyline, so it reads like a drawn line. */
function densify(pts: Pt[], step: number): Pt[] {
  const out: Pt[] = [pts[0]!];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const n = Math.max(1, Math.round(dist(a, b) / Math.max(step, 1e-6)));
    for (let k = 1; k <= n; k++) out.push(add(a, mul(sub(b, a), k / n)));
  }
  return out.map(r1);
}

function inMask(m: ItemMask, p: Pt): boolean {
  const gx = Math.floor((p[0] - m.x0) / m.sx);
  const gy = Math.floor((p[1] - m.y0) / m.sy);
  return gx >= 0 && gy >= 0 && gx < m.w && gy < m.h && m.data[gy * m.w + gx] === 1;
}

/**
 * How far the silhouette reaches from p on each side across `dir`, in image pixels
 * (Infinity on a side that runs on past `reach`, into the body); null when p is outside it.
 */
export function halfWidths(m: ItemMask, p: Pt, dir: Pt, reach: number): [number, number] | null {
  if (!inMask(m, p)) return null;
  const step = Math.min(m.sx, m.sy) * 0.5;
  const d = unit(dir);
  const side = (sgn: number) => {
    let t = 0;
    while (t <= reach && inMask(m, add(p, mul(d, sgn * (t + step))))) t += step;
    return t > reach ? Infinity : t + step / 2;
  };
  return [side(1), side(-1)];
}

/** Full thickness of the silhouette through p across `dir`; null when a side runs past `reach`. */
export function widthAcross(m: ItemMask, p: Pt, dir: Pt, reach: number): number | null {
  const h = halfWidths(m, p, dir, reach);
  return h && Number.isFinite(h[0]) && Number.isFinite(h[1]) ? h[0] + h[1] : null;
}

/**
 * A limb's thickness from its free side: twice the distance from the bone to the nearer edge.
 * The silhouette often joins a limb to its neighbour (legs side by side, a hand on a hip),
 * so the far side can't be trusted. The quantile q of the readings along its bones (legs take
 * a low one: a boot is clothing, not the leg), or null when too little could be measured.
 */
function limbWidth(m: ItemMask | null | undefined, pts: Pt[], hi: number, q: number): number | null {
  const got: number[] = [];
  if (m) {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const across = perp(unit(sub(b, a)));
      for (const t of [0.3, 0.45, 0.6, 0.75]) {
        const h = halfWidths(m, add(a, mul(sub(b, a), t)), across, hi);
        const near = h ? Math.min(h[0], h[1]) : Infinity;
        if (Number.isFinite(near)) got.push(near * 2);
      }
    }
  }
  if (got.length < 2) return null;
  got.sort((a, b) => a - b);
  return got[Math.round((got.length - 1) * q)]!;
}

/** Left and right limbs get one thickness (people are symmetric; one side often measures badly). */
function pairWidth(a: number | null, b: number | null, fallback: number, lo: number, hi: number): number {
  const got = [a, b].filter((v): v is number => v !== null);
  return clamp(got.length ? got.reduce((t, v) => t + v, 0) / got.length : fallback, lo, hi);
}

/**
 * The silhouette above the forehead, from the run of the mask under the head's centre on
 * every row going up. A hat with a brim becomes two strokes: the brim as a thin ellipse as
 * wide as the widest rows (it revolves into a flat disc even when the photo shows it tilted)
 * and the crown above it; anything else (a hairdo, a cap) one outline. Null when it is only
 * the top of a bare head.
 */
export function aboveHead(m: ItemMask, head: { c: Pt; rx: number; ry: number }): FigureStroke[] | null {
  const cut = head.c[1] - head.ry * 0.35;
  const gyCut = Math.floor((cut - m.y0) / m.sy);
  const gcx = Math.floor((head.c[0] - m.x0) / m.sx);
  const reach = Math.ceil((head.rx * 0.6) / m.sx);
  const rows: { gy: number; l: number; r: number }[] = [];
  let lastL = gcx;
  let lastR = gcx;
  for (let gy = Math.min(gyCut, m.h - 1); gy >= 0; gy--) {
    const row = gy * m.w;
    // start from the column under the head's centre, or the nearest filled cell within reach of the last run
    let seed = -1;
    const centre = Math.round((lastL + lastR) / 2);
    for (let k = 0; k <= Math.max(reach, Math.round((lastR - lastL) / 2)); k++) {
      if (centre - k >= 0 && m.data[row + centre - k]) {
        seed = centre - k;
        break;
      }
      if (centre + k < m.w && m.data[row + centre + k]) {
        seed = centre + k;
        break;
      }
    }
    if (seed < 0) break;
    let l = seed;
    let r = seed;
    while (l > 0 && m.data[row + l - 1]) l--;
    while (r < m.w - 1 && m.data[row + r + 1]) r++;
    rows.push({ gy, l, r });
    lastL = l;
    lastR = r;
  }
  if (rows.length < 3) return null;
  const toImg = (gx: number, gy: number): Pt => [m.x0 + gx * m.sx, m.y0 + gy * m.sy];
  const outline = (rs: typeof rows): Pt[] => {
    const left = rs.map((q) => toImg(q.l, q.gy));
    const right = rs.map((q) => toImg(q.r + 1, q.gy)).reverse();
    return chaikin(simplifyClosed([...left, ...right], Math.min(m.sx, m.sy) * 0.8)).map(r1);
  };
  const widthOf = (q: (typeof rows)[number]) => (q.r - q.l + 1) * m.sx;
  const top = m.y0 + rows[rows.length - 1]!.gy * m.sy;
  const spanL = Math.min(...rows.map((q) => q.l));
  const spanR = Math.max(...rows.map((q) => q.r));
  const span = (spanR - spanL + 1) * m.sx;
  // a hat brim is wider than the head; a crown or a hairdo rises well above the skull
  if (span < head.rx * 2 * 1.2 && top > head.c[1] - head.ry * 1.2) return null;
  // a brimmed hat: the brim is the widest band (a tilted brim merges with the crown in the photo, so
  // rows can't be split by width), as wide as the whole hat; the crown sits on the head, about as wide
  // as it, and rises from the brim to the top of the silhouette
  const widest = Math.max(...rows.map(widthOf));
  const band = rows.filter((q) => widthOf(q) >= widest * 0.85);
  const brimY = m.y0 + (band.reduce((t, q) => t + q.gy, 0) / band.length + 0.5) * m.sy;
  const crownH = brimY - top;
  if (span >= head.rx * 2 * 1.3 && crownH >= head.rx * 2 * 0.25) {
    const c: Pt = [head.c[0], brimY];
    const thick = clamp(band.length * m.sy * 0.35, span * 0.035, span * 0.07);
    const foot = head.rx * 2 * 1.05;
    // a smooth rounded block narrowing a little to the top (row-by-row widths would revolve into ridges)
    const crownPts: Pt[] = [
      [c[0] - foot / 2, c[1]],
      [c[0] - foot * 0.42, c[1] - crownH * 0.75],
      [c[0] - foot * 0.3, top],
      [c[0] + foot * 0.3, top],
      [c[0] + foot * 0.42, c[1] - crownH * 0.75],
      [c[0] + foot / 2, c[1]],
    ];
    return [
      { label: BRIM_LABEL, points: ellipse(c, span / 2, thick, [0, -1], 32), closed: true },
      { label: CROWN_LABEL, points: chaikin(chaikin(crownPts)).map(r1), closed: true },
    ];
  }
  return [{ label: TOP_LABEL, points: outline(rows), closed: true }];
}

/**
 * One stroke per body part from the 33 pose landmarks (image pixels). Null when the pose is
 * not a usable figure (no shoulders and hips, or too few limbs).
 */
export type ColourAt = (p: Pt) => [number, number, number];

const colourGap = (a: [number, number, number], b: [number, number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const medianColour = (cs: [number, number, number][]): [number, number, number] =>
  [0, 1, 2].map((k) => cs.map((c) => c[k]!).sort((x, y) => x - y)[Math.floor(cs.length / 2)]!) as [number, number, number];

/**
 * Where the shin changes colour for good (jeans into a boot, a sock, a bare leg into a shoe):
 * the fraction of the way from knee to ankle, or null when the lower leg keeps the thigh's colour.
 */
export function bootTop(colourAt: ColourAt, hip: Pt, knee: Pt, ankle: Pt): number | null {
  const along = (a: Pt, b: Pt, t: number): Pt => add(a, mul(sub(b, a), t));
  const thigh = medianColour([0.25, 0.4, 0.55, 0.7, 0.85].map((t) => colourAt(along(hip, knee, t))));
  const n = 20;
  const shin = Array.from({ length: n + 1 }, (_, i) => colourAt(along(knee, ankle, i / n)));
  for (let i = 2; i <= n - 3; i++) {
    const rest = shin.slice(i);
    const differ = rest.filter((c) => colourGap(c, thigh) > 70).length;
    if (colourGap(shin[i]!, thigh) > 70 && differ >= rest.length * 0.8) {
      // the boot must be one colour of its own, not the background showing through
      const boot = medianColour(rest);
      if (colourGap(boot, thigh) > 70) return i / n;
    }
  }
  return null;
}

export function figureStrokes(j: Joint[], mask?: ItemMask | null, colourAt?: ColourAt): FigureStroke[] | null {
  if (j.length < 33) return null;
  const ok = (i: number) => (j[i]?.v ?? 0) >= SEEN;
  const P = (i: number): Pt => [j[i]!.x, j[i]!.y];
  if (!ok(L_SH) || !ok(R_SH) || !ok(L_HIP) || !ok(R_HIP)) return null;
  const ls = P(L_SH);
  const rs = P(R_SH);
  const lh = P(L_HIP);
  const rh = P(R_HIP);
  const shW = dist(ls, rs);
  const hipW = dist(lh, rh);
  const shMid = mid(ls, rs);
  const hipMid = mid(lh, rh);
  const torsoLen = dist(shMid, hipMid);
  if (torsoLen < 4) return null;
  const up = unit(sub(shMid, hipMid));
  // a figure standing up and facing us (or turned partly): shoulders and hips apart, upright within
  // about 60 degrees. A detector "finding" a person in a mug gives a squashed, sideways pose.
  if (shW < torsoLen * 0.4 || hipW < torsoLen * 0.2 || -up[1] < 0.5) return null;
  // shoulder to shoulder, as seen in the picture
  const across = unit(sub(rs, ls));
  const step = Math.max(2, torsoLen / 12);

  const torso: FigureStroke = (() => {
    const shHalf = shW * 0.5 * 1.12;
    const hipHalf = Math.max(hipW * 0.5 * 1.45, shW * 0.36);
    const top = add(shMid, mul(up, torsoLen * 0.06));
    const bottom = sub(hipMid, mul(up, torsoLen * 0.08));
    const quad: Pt[] = [sub(top, mul(across, shHalf)), add(top, mul(across, shHalf)), add(bottom, mul(across, hipHalf)), sub(bottom, mul(across, hipHalf))];
    return { label: "torso", points: chaikin(chaikin(quad)).map(r1), closed: true };
  })();
  const out: FigureStroke[] = [torso];

  // head: around the ears (the skull's centre sits a little above them), as wide as the face
  let head: { c: Pt; rx: number; ry: number } | null = null;
  const faceIds = [NOSE, L_EYE, R_EYE, L_EAR, R_EAR, MOUTH_L, MOUTH_R].filter(ok);
  const faceUp = faceIds.length ? (centroid(faceIds.map(P))[0] - shMid[0]) * up[0] + (centroid(faceIds.map(P))[1] - shMid[1]) * up[1] : 0;
  // the face sits above the shoulders
  if (faceIds.length >= 2 && faceUp > torsoLen * 0.15) {
    const ears = ok(L_EAR) && ok(R_EAR);
    const earD = ears ? Math.max(dist(P(L_EAR), P(R_EAR)), shW * 0.25) : shW * 0.45;
    const base: Pt = ears ? mid(P(L_EAR), P(R_EAR)) : ok(NOSE) ? P(NOSE) : centroid(faceIds.map(P));
    let rx = earD * 0.62;
    // the face is widest somewhere between the eyes and the mouth
    const runs = mask ? [0.25, 0, -0.25, -0.5].map((k) => widthAcross(mask, add(base, mul(up, earD * k)), across, earD * 1.4)).filter((r): r is number => r !== null) : [];
    if (runs.length) rx = clamp(Math.max(...runs) / 2, earD * 0.45, earD);
    rx = Math.max(rx, shW * 0.2);
    const ry = rx * 1.15;
    const c = add(base, mul(up, rx * 0.15));
    head = { c, rx, ry };
    out.push({ label: "head", points: ellipse(c, rx, ry, up), closed: true });
    // the neck, when the chin clears the shoulders
    const chin = sub(c, mul(up, ry * 0.85));
    const neckBase = add(shMid, mul(up, torsoLen * 0.02));
    if ((chin[0] - neckBase[0]) * up[0] + (chin[1] - neckBase[1]) * up[1] > rx * 0.15) {
      out.push({ label: "neck", points: densify([neckBase, chin], step), closed: false, width: rx * 0.55 });
    }
  }

  const arms = (
    [
      [L_SH, L_EL, L_WR, L_INDEX, L_PINKY, "left"],
      [R_SH, R_EL, R_WR, R_INDEX, R_PINKY, "right"],
    ] as const
  )
    .filter(([, e]) => ok(e))
    .map(([s, e, w, idx, pk, side]) => {
      const pts: Pt[] = ok(w) ? [P(s), P(e), P(w)] : [P(s), P(e)];
      return { pts, s, e, w, idx, pk, side, upper: dist(P(s), P(e)), got: limbWidth(mask, pts, dist(P(s), P(e)) * 0.6, 0.5) };
    });
  if (arms.length) {
    const upper = Math.max(...arms.map((a) => a.upper));
    const width = pairWidth(arms[0]!.got, arms[1]?.got ?? null, Math.max(upper * 0.32, shW * 0.16), upper * 0.18, upper * 0.6);
    for (const { pts, e, w, idx, pk, side } of arms) {
      out.push({ label: `${side} arm`, points: densify(pts, step), closed: false, width });
      if (!ok(w)) continue;
      const tips = [idx, pk].filter(ok).map(P);
      const reachTip = tips.length ? centroid(tips) : add(P(w), mul(unit(sub(P(w), P(e))), width));
      const hr = Math.max(width * 0.6, dist(P(w), reachTip) * 0.55);
      out.push({ label: `${side} hand`, points: ellipse(mid(P(w), reachTip), hr, hr, up, 16), closed: true });
    }
  }

  const legs = (
    [
      [L_HIP, L_KNEE, L_ANK, L_HEEL, L_FOOT, "left"],
      [R_HIP, R_KNEE, R_ANK, R_HEEL, R_FOOT, "right"],
    ] as const
  )
    .filter(([, k]) => ok(k))
    .map(([h, k, a, heel, toe, side]) => {
      const pts: Pt[] = ok(a) ? [P(h), P(k), P(a)] : [P(h), P(k)];
      return { pts, h, k, a, heel, toe, side, thigh: dist(P(h), P(k)), got: limbWidth(mask, pts, dist(P(h), P(k)) * 0.7, 0.25) };
    });
  if (legs.length) {
    const thigh = Math.max(...legs.map((l) => l.thigh));
    const width = pairWidth(legs[0]!.got, legs[1]?.got ?? null, thigh * 0.42, thigh * 0.22, thigh * 0.7);
    for (const { pts, h, k, a, heel, toe, side } of legs) {
      out.push({ label: `${side} leg`, points: densify(pts, step), closed: false, width });
      if (!ok(a)) continue;
      // tall boots (or socks): the lower leg in a colour of its own, from where it starts down to the ankle
      const t = colourAt ? bootTop(colourAt, P(h), P(k), P(a)) : null;
      if (t !== null && t < 0.8) {
        const from = add(P(k), mul(sub(P(a), P(k)), t));
        const bw = Math.max(width * 1.2, limbWidth(mask, [from, P(a)], width * 1.8, 0.5) ?? 0);
        out.push({ label: `${side} boot`, points: densify([from, P(a)], step), closed: false, width: Math.min(bw, width * 1.8) });
      }
      // the shoe reaches from the ankle down to the sole (the lower of heel and toe), and from heel to toe;
      // seen from the front a foot points at the viewer and looks short, so it is at least a little wider than the leg
      const back = ok(heel) ? P(heel) : P(a);
      const front = ok(toe) ? P(toe) : sub(P(a), mul(up, width * 0.5));
      const below = (q: Pt) => -((q[0] - P(a)[0]) * up[0] + (q[1] - P(a)[1]) * up[1]);
      const drop = Math.max(below(back), below(front), width * 0.5);
      const ry = Math.max((drop / 2) * 1.15, width * 0.4);
      const sideways = (q: Pt) => (q[0] - P(a)[0]) * across[0] + (q[1] - P(a)[1]) * across[1];
      const span = [sideways(back), sideways(front), 0];
      const rx = Math.max((Math.max(...span) - Math.min(...span)) / 2 + width * 0.3, width * 0.65);
      const c = add(add(P(a), mul(across, (Math.max(...span) + Math.min(...span)) / 2)), mul(up, -drop / 2));
      out.push({ label: `${side} foot`, points: ellipse(c, rx, ry, up, 20), closed: true });
    }
  }

  if (mask && head) out.push(...(aboveHead(mask, head) ?? []));
  const limbs = out.filter((s) => / (arm|leg)$/.test(s.label)).length;
  return head && limbs >= 3 ? out : null;
}
