/**
 * Pure geometry for the canvas: viewport maths, hit-testing, resizing, connector routing.
 * No DOM here, so all of it is unit-tested (geometry.test.ts).
 */
export type Kind = 'sticky' | 'rect' | 'ellipse' | 'text' | 'connector' | 'frame';

export interface Obj {
  id: string;
  type: Kind;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  z: number;
  color?: string;
  from?: string;
  to?: string;
}

export interface Pt {
  x: number;
  y: number;
}

/** screen = world * k + (x, y) */
export interface Viewport {
  x: number;
  y: number;
  k: number;
}

export const MIN_K = 0.1;
export const MAX_K = 4;
export const FRAME_HEADER = 30;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const toWorld = (v: Viewport, sx: number, sy: number): Pt => ({
  x: (sx - v.x) / v.k,
  y: (sy - v.y) / v.k,
});
export const toScreen = (v: Viewport, wx: number, wy: number): Pt => ({
  x: wx * v.k + v.x,
  y: wy * v.k + v.y,
});

/** Zoom keeping the world point under the cursor fixed. */
export function zoomAt(v: Viewport, sx: number, sy: number, factor: number): Viewport {
  const k = clamp(v.k * factor, MIN_K, MAX_K);
  const w = toWorld(v, sx, sy);
  return { k, x: sx - w.x * k, y: sy - w.y * k };
}

export const center = (o: Pick<Obj, 'x' | 'y' | 'w' | 'h'>): Pt => ({
  x: o.x + o.w / 2,
  y: o.y + o.h / 2,
});

/** Frames first, then connectors, then everything else; z (then id) within a layer. */
export function drawOrder(objs: Obj[]): Obj[] {
  const rank = (o: Obj) => (o.type === 'frame' ? 0 : o.type === 'connector' ? 1 : 2);
  return [...objs].sort((a, b) => rank(a) - rank(b) || a.z - b.z || (a.id < b.id ? -1 : 1));
}

/** Point where the ray from the shape's centre towards `toward` leaves the shape. */
export function clipToShape(o: Obj, toward: Pt): Pt {
  const c = center(o);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const rx = o.w / 2;
  const ry = o.h / 2;
  let t: number;
  if (o.type === 'ellipse') t = 1 / Math.sqrt((dx / rx) ** 2 + (dy / ry) ** 2);
  else
    t = Math.min(dx === 0 ? Infinity : rx / Math.abs(dx), dy === 0 ? Infinity : ry / Math.abs(dy));
  if (t >= 1) return c; // target is inside the shape
  return { x: c.x + dx * t, y: c.y + dy * t };
}

export interface Route {
  a: Pt;
  b: Pt;
  danglingFrom: boolean;
  danglingTo: boolean;
}

/**
 * Connectors store only endpoint ids; the line is computed at render time, so moving a shape
 * reroutes it and nothing stale is stored. If an endpoint id no longer exists the connector
 * is "dangling": it falls back to its stored x,y / x+w,y+h and the UI flags it, never crashes.
 */
export function route(c: Obj, byId: Map<string, Obj>): Route {
  const A = c.from ? byId.get(c.from) : undefined;
  const B = c.to ? byId.get(c.to) : undefined;
  const a0 = A ? center(A) : { x: c.x, y: c.y };
  const b0 = B ? center(B) : { x: c.x + c.w, y: c.y + c.h };
  return {
    a: A ? clipToShape(A, b0) : a0,
    b: B ? clipToShape(B, a0) : b0,
    danglingFrom: !!c.from && !A,
    danglingTo: !!c.to && !B,
  };
}

export function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1);
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Is the world point on this object? Frames only respond on header/border so clicks fall through. */
export function hits(o: Obj, p: Pt, k: number, byId: Map<string, Obj>): boolean {
  if (o.type === 'connector') {
    const r = route(o, byId);
    return distToSegment(p, r.a, r.b) <= 7 / k;
  }
  const inside = p.x >= o.x && p.x <= o.x + o.w && p.y >= o.y && p.y <= o.y + o.h;
  if (o.type === 'frame') {
    if (!inside) return false;
    const edge = 6 / k;
    return (
      p.y <= o.y + FRAME_HEADER ||
      p.x <= o.x + edge ||
      p.x >= o.x + o.w - edge ||
      p.y >= o.y + o.h - edge
    );
  }
  if (o.type === 'ellipse') {
    const c = center(o);
    return ((p.x - c.x) / (o.w / 2)) ** 2 + ((p.y - c.y) / (o.h / 2)) ** 2 <= 1;
  }
  return inside;
}

/** Topmost object under the point (searches the draw order back to front). */
export function hitTest(ordered: Obj[], p: Pt, k: number): Obj | null {
  const byId = new Map(ordered.map((o) => [o.id, o]));
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (hits(ordered[i]!, p, k, byId)) return ordered[i]!;
  }
  return null;
}

export type Handle = 'nw' | 'ne' | 'sw' | 'se';

export function handleAt(o: Obj, p: Pt, k: number): Handle | null {
  if (o.type === 'connector') return null;
  const r = 9 / k;
  const corners: [Handle, number, number][] = [
    ['nw', o.x, o.y],
    ['ne', o.x + o.w, o.y],
    ['sw', o.x, o.y + o.h],
    ['se', o.x + o.w, o.y + o.h],
  ];
  for (const [h, cx, cy] of corners) if (Math.hypot(p.x - cx, p.y - cy) <= r) return h;
  return null;
}

export function resizeRect(
  o: Pick<Obj, 'x' | 'y' | 'w' | 'h'>,
  handle: Handle,
  dx: number,
  dy: number,
  min = 24,
): Pick<Obj, 'x' | 'y' | 'w' | 'h'> {
  let { x, y, w, h } = o;
  if (handle.includes('e')) w = Math.max(min, o.w + dx);
  if (handle.includes('s')) h = Math.max(min, o.h + dy);
  if (handle.includes('w')) {
    w = Math.max(min, o.w - dx);
    x = o.x + (o.w - w);
  }
  if (handle.includes('n')) {
    h = Math.max(min, o.h - dy);
    y = o.y + (o.h - h);
  }
  return { x, y, w, h };
}

/** Ids of non-frame objects whose centre lies inside the frame (membership is geometric). */
export function frameMembers(frame: Obj, objs: Obj[]): string[] {
  return objs
    .filter((o) => o.id !== frame.id && o.type !== 'frame')
    .filter((o) => {
      const c = o.type === 'connector' ? { x: o.x, y: o.y } : center(o);
      return (
        c.x >= frame.x && c.x <= frame.x + frame.w && c.y >= frame.y && c.y <= frame.y + frame.h
      );
    })
    .map((o) => o.id);
}

/** Greedy word wrap using a caller-supplied width function (canvas measureText in the app). */
export function wrapText(measure: (s: string) => number, text: string, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if (word === '') continue;
      if (measure(line + word) <= maxW || line === '') {
        line += word;
        // a single word wider than the box is broken by characters
        while (measure(line) > maxW && line.length > 1) {
          let cut = line.length - 1;
          while (cut > 1 && measure(line.slice(0, cut)) > maxW) cut--;
          out.push(line.slice(0, cut));
          line = line.slice(cut);
        }
      } else {
        out.push(line.trimEnd());
        line = word.trimStart();
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

/** The part of the world on screen, grown a little so shadows and badges are not cut off. */
export function visibleRect(v: Viewport, width: number, height: number, margin = 40) {
  const a = toWorld(v, -margin, -margin);
  const b = toWorld(v, width + margin, height + margin);
  return { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
}

/** Can any of this object be on screen? A connector is judged by the line actually drawn. */
export function onScreen(
  o: Obj,
  byId: Map<string, Obj>,
  r: { x1: number; y1: number; x2: number; y2: number },
): boolean {
  let { x, y, w, h } = o;
  if (o.type === 'connector') {
    const line = route(o, byId);
    x = Math.min(line.a.x, line.b.x);
    y = Math.min(line.a.y, line.b.y);
    w = Math.abs(line.a.x - line.b.x);
    h = Math.abs(line.a.y - line.b.y);
  }
  return x <= r.x2 && x + w >= r.x1 && y <= r.y2 && y + h >= r.y1;
}
