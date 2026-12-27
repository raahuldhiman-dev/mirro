import {
  FRAME_HEADER,
  drawOrder,
  route,
  wrapText,
  onScreen,
  visibleRect,
  type Obj,
  type Pt,
  type Viewport,
} from './geometry.js';

export interface RemoteCursor {
  name: string;
  color: string;
  x: number;
  y: number;
}

export interface Draft {
  kind: 'shape' | 'connector';
  type?: Obj['type'];
  a: Pt;
  b: Pt;
  fromId?: string;
  hoverId?: string;
}

export interface Scene {
  vp: Viewport;
  width: number;
  height: number;
  dpr: number;
  objects: Obj[];
  selection: Set<string>;
  editingId: string | null;
  cursors: RemoteCursor[];
  draft: Draft | null;
  commentCounts: Map<string, number>;
  showHandles: boolean;
  /** Exports: keep text and shadows however small the scale, and leave out the dot grid. */
  fullDetail?: boolean;
}

const FONT = '16px system-ui, -apple-system, Segoe UI, sans-serif';
const LINE = 21;

const FILL: Record<string, string> = { rect: '#ffffff', ellipse: '#ffffff', sticky: '#fde68a' };

let detail = { text: true, shadow: true };

/** Sorting 2,000 objects every frame while panning is wasted work: the model hands out the same
 *  array until something changes. */
const layouts = new WeakMap<Obj[], { ordered: Obj[]; byId: Map<string, Obj> }>();
function layout(objects: Obj[]) {
  let l = layouts.get(objects);
  if (!l) {
    const ordered = drawOrder(objects);
    l = { ordered, byId: new Map(ordered.map((o) => [o.id, o])) };
    layouts.set(objects, l);
  }
  return l;
}

/** Word wrapping measures every word, so remember it per text and width. */
const wrapped = new Map<string, string[]>();
function wrap(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const key = `${Math.round(width)}|${text}`;
  let lines = wrapped.get(key);
  if (!lines) {
    if (wrapped.size > 5000) wrapped.clear();
    lines = wrapText((t) => ctx.measureText(t).width, text, width);
    wrapped.set(key, lines);
  }
  return lines;
}

/** Everything is drawn with canvas fillText: user text is never turned into HTML. */
export function draw(ctx: CanvasRenderingContext2D, s: Scene) {
  const { vp, dpr } = s;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, s.width, s.height);
  ctx.fillStyle = '#f7f8fd';
  ctx.fillRect(0, 0, s.width, s.height);
  if (!s.fullDetail) grid(ctx, s);

  ctx.setTransform(dpr * vp.k, 0, 0, dpr * vp.k, dpr * vp.x, dpr * vp.y);
  const { ordered, byId } = layout(s.objects);
  const view = visibleRect(vp, s.width, s.height);
  // zoomed far out, text is a smudge and soft shadows are invisible: both are costly, so skip them
  detail = { text: s.fullDetail || vp.k >= 0.3, shadow: s.fullDetail || vp.k >= 0.6 };

  for (const o of ordered) {
    if (!onScreen(o, byId, view)) continue;
    const sel = s.selection.has(o.id);
    const text = s.editingId === o.id ? '' : o.text; // the editor overlay shows it instead
    if (o.type === 'frame') frame(ctx, o, text, sel);
    else if (o.type === 'connector') connector(ctx, o, byId, text, sel, vp.k);
    else shape(ctx, o, text, sel);
    const n = s.commentCounts.get(o.id);
    if (n) badge(ctx, o, n);
  }

  if (s.showHandles) {
    for (const id of s.selection) {
      const o = byId.get(id);
      if (o && o.type !== 'connector') handles(ctx, o, vp.k);
    }
  }
  if (s.draft) drawDraft(ctx, s.draft, byId, vp.k);
  for (const c of s.cursors) cursor(ctx, c, vp.k);
}

function grid(ctx: CanvasRenderingContext2D, s: Scene) {
  let step = 24 * s.vp.k;
  while (step < 12) step *= 2;
  if (step > 200) return;
  ctx.fillStyle = '#d6d9ea';
  const ox = ((s.vp.x % step) + step) % step;
  const oy = ((s.vp.y % step) + step) % step;
  for (let x = ox; x < s.width; x += step)
    for (let y = oy; y < s.height; y += step) ctx.fillRect(x, y, 1.5, 1.5);
}

function drawText(ctx: CanvasRenderingContext2D, o: Obj, text: string, center: boolean, pad = 10) {
  if (!text || !detail.text) return;
  ctx.font = FONT;
  ctx.fillStyle = '#1f2937';
  ctx.textBaseline = 'top';
  const lines = wrap(ctx, text, o.w - pad * 2);
  const maxLines = Math.max(1, Math.floor((o.h - pad * 2) / LINE));
  const shown = lines.slice(0, maxLines);
  const total = shown.length * LINE;
  let y = center ? o.y + (o.h - total) / 2 : o.y + pad;
  ctx.save();
  ctx.beginPath();
  ctx.rect(o.x, o.y, o.w, o.h);
  ctx.clip();
  ctx.textAlign = center ? 'center' : 'left';
  for (const line of shown) {
    ctx.fillText(line, center ? o.x + o.w / 2 : o.x + pad, y);
    y += LINE;
  }
  ctx.restore();
}

function shape(ctx: CanvasRenderingContext2D, o: Obj, text: string, sel: boolean) {
  const fill = o.color ?? FILL[o.type];
  if (o.type === 'sticky') {
    ctx.save();
    ctx.shadowColor = detail.shadow ? 'rgba(30,27,75,.22)' : 'transparent';
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 4;
    ctx.fillStyle = fill ?? '#fde68a';
    ctx.beginPath();
    ctx.roundRect(o.x, o.y, o.w, o.h, 6);
    ctx.fill();
    ctx.restore();
    drawText(ctx, o, text, false, 12);
  } else if (o.type === 'rect') {
    ctx.fillStyle = fill ?? '#fff';
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(o.x, o.y, o.w, o.h, 10);
    ctx.fill();
    ctx.stroke();
    drawText(ctx, o, text, true);
  } else if (o.type === 'ellipse') {
    ctx.fillStyle = fill ?? '#fff';
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.ellipse(o.x + o.w / 2, o.y + o.h / 2, o.w / 2, o.h / 2, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    drawText(ctx, o, text, true, o.w * 0.15);
  } else {
    // free text
    if (o.color) {
      ctx.fillStyle = o.color;
      ctx.fillRect(o.x, o.y, o.w, o.h);
    }
    drawText(ctx, o, text, false, 4);
  }
  if (sel) outline(ctx, o);
}

function frame(ctx: CanvasRenderingContext2D, o: Obj, text: string, sel: boolean) {
  ctx.fillStyle = o.color ? o.color + '33' : 'rgba(100,116,139,.07)';
  ctx.strokeStyle = '#94a3b8';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(o.x, o.y, o.w, o.h, 10);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = 'rgba(100,116,139,.14)';
  ctx.beginPath();
  ctx.roundRect(o.x, o.y, o.w, FRAME_HEADER, [10, 10, 0, 0]);
  ctx.fill();
  if (text) {
    ctx.font = '600 15px system-ui, sans-serif';
    ctx.fillStyle = '#334155';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.save();
    ctx.beginPath();
    ctx.rect(o.x, o.y, o.w, FRAME_HEADER);
    ctx.clip();
    ctx.fillText(text.split('\n')[0] ?? '', o.x + 10, o.y + FRAME_HEADER / 2);
    ctx.restore();
  }
  if (sel) outline(ctx, o);
}

function connector(
  ctx: CanvasRenderingContext2D,
  o: Obj,
  byId: Map<string, Obj>,
  text: string,
  sel: boolean,
  k: number,
) {
  const r = route(o, byId);
  ctx.strokeStyle = sel ? '#4f46e5' : '#475569';
  ctx.fillStyle = ctx.strokeStyle;
  ctx.lineWidth = sel ? 3 : 2;
  ctx.setLineDash(r.danglingFrom || r.danglingTo ? [6, 5] : []);
  ctx.beginPath();
  ctx.moveTo(r.a.x, r.a.y);
  ctx.lineTo(r.b.x, r.b.y);
  ctx.stroke();
  ctx.setLineDash([]);
  arrow(ctx, r.a, r.b);
  // a missing endpoint is shown, not hidden, so the user can see and fix it
  for (const [dangling, p] of [
    [r.danglingFrom, r.a],
    [r.danglingTo, r.b],
  ] as const) {
    if (!dangling) continue;
    ctx.strokeStyle = '#dc2626';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 6 / Math.max(k, 0.5), 0, Math.PI * 2);
    ctx.stroke();
  }
  if (text) {
    ctx.font = '14px system-ui, sans-serif';
    const mx = (r.a.x + r.b.x) / 2;
    const my = (r.a.y + r.b.y) / 2;
    const w = ctx.measureText(text).width + 10;
    ctx.fillStyle = '#f6f7f9';
    ctx.fillRect(mx - w / 2, my - 10, w, 20);
    ctx.fillStyle = '#1f2937';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text.split('\n')[0] ?? '', mx, my);
  }
}

function arrow(ctx: CanvasRenderingContext2D, a: Pt, b: Pt) {
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const len = 12;
  ctx.beginPath();
  ctx.moveTo(b.x, b.y);
  ctx.lineTo(b.x - len * Math.cos(ang - 0.4), b.y - len * Math.sin(ang - 0.4));
  ctx.lineTo(b.x - len * Math.cos(ang + 0.4), b.y - len * Math.sin(ang + 0.4));
  ctx.closePath();
  ctx.fill();
}

function outline(ctx: CanvasRenderingContext2D, o: Obj) {
  ctx.strokeStyle = '#4f46e5';
  ctx.lineWidth = 2;
  ctx.setLineDash([]);
  ctx.strokeRect(o.x - 3, o.y - 3, o.w + 6, o.h + 6);
}

function handles(ctx: CanvasRenderingContext2D, o: Obj, k: number) {
  const r = 5 / k;
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#4f46e5';
  ctx.lineWidth = 2 / k;
  for (const [x, y] of [
    [o.x, o.y],
    [o.x + o.w, o.y],
    [o.x, o.y + o.h],
    [o.x + o.w, o.y + o.h],
  ] as const) {
    ctx.beginPath();
    ctx.rect(x - r, y - r, r * 2, r * 2);
    ctx.fill();
    ctx.stroke();
  }
}

function badge(ctx: CanvasRenderingContext2D, o: Obj, n: number) {
  const x = o.x + o.w - 2; // above the corner, clear of the resize handle
  const y = o.y - 20;
  ctx.fillStyle = '#4f46e5';
  ctx.beginPath();
  ctx.arc(x, y, 11, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(n), x, y + 0.5);
}

function drawDraft(ctx: CanvasRenderingContext2D, d: Draft, byId: Map<string, Obj>, k: number) {
  ctx.save();
  ctx.setLineDash([8 / k, 6 / k]);
  ctx.strokeStyle = '#4f46e5';
  ctx.lineWidth = 2 / k;
  if (d.kind === 'shape') {
    const x = Math.min(d.a.x, d.b.x);
    const y = Math.min(d.a.y, d.b.y);
    const w = Math.abs(d.a.x - d.b.x);
    const h = Math.abs(d.a.y - d.b.y);
    ctx.fillStyle = 'rgba(79,70,229,.08)';
    if (d.type === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
    }
  } else {
    const from = d.fromId ? byId.get(d.fromId) : undefined;
    if (from) {
      const c = { x: from.x + from.w / 2, y: from.y + from.h / 2 };
      ctx.beginPath();
      ctx.moveTo(c.x, c.y);
      ctx.lineTo(d.b.x, d.b.y);
      ctx.stroke();
    }
    const hover = d.hoverId ? byId.get(d.hoverId) : undefined;
    if (hover) ctx.strokeRect(hover.x - 4, hover.y - 4, hover.w + 8, hover.h + 8);
  }
  ctx.restore();
}

function cursor(ctx: CanvasRenderingContext2D, c: RemoteCursor, k: number) {
  const s = 1 / k;
  ctx.save();
  ctx.translate(c.x, c.y);
  ctx.scale(s, s);
  ctx.fillStyle = c.color;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 17);
  ctx.lineTo(5, 13);
  ctx.lineTo(11, 20);
  ctx.lineTo(14, 18);
  ctx.lineTo(8, 11);
  ctx.lineTo(14, 10);
  ctx.closePath();
  ctx.fill();
  ctx.font = '600 12px system-ui, sans-serif';
  const w = ctx.measureText(c.name).width + 12;
  ctx.fillRect(14, 18, w, 20);
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(c.name, 20, 28.5);
  ctx.restore();
}
