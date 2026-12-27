/**
 * Export to PNG, SVG and PDF, all in the browser: no server round trip and no library.
 * PNG reuses the canvas renderer, SVG is written from the same objects and geometry, and PDF is
 * a one-page file wrapping a JPEG of the canvas.
 */
import {
  FRAME_HEADER,
  drawOrder,
  route,
  wrapText,
  type Obj,
  type Pt,
  type Viewport,
} from './geometry.js';
import { draw } from './render.js';

export interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

const PAD = 40;

/** The smallest box around everything drawn, plus a margin. Connectors count by their line. */
export function bounds(objects: Obj[]): Bounds {
  const byId = new Map(objects.map((o) => [o.id, o]));
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  const add = (x: number, y: number) => {
    x1 = Math.min(x1, x);
    y1 = Math.min(y1, y);
    x2 = Math.max(x2, x);
    y2 = Math.max(y2, y);
  };
  for (const o of objects) {
    if (o.type === 'connector') {
      const r = route(o, byId);
      add(r.a.x, r.a.y);
      add(r.b.x, r.b.y);
    } else {
      add(o.x, o.y);
      add(o.x + o.w, o.y + o.h);
    }
  }
  if (x1 === Infinity) return { x: 0, y: 0, w: 2 * PAD, h: 2 * PAD };
  return { x: x1 - PAD, y: y1 - PAD, w: x2 - x1 + 2 * PAD, h: y2 - y1 + 2 * PAD };
}

/** Pixels per board unit: sharp for small boards, capped so a huge one still fits in a canvas. */
export function exportScale(b: Bounds, maxSide = 8000, maxArea = 16_000_000): number {
  return Math.min(2, maxSide / b.w, maxSide / b.h, Math.sqrt(maxArea / (b.w * b.h)));
}

/** User text goes into XML, so everything with a meaning there is escaped. */
export function escapeXml(s: string): string {
  return (
    s
      // control characters are not allowed in XML at all
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  );
}

const n = (v: number) => Math.round(v * 100) / 100;
const colour = (c: string | undefined, fallback: string) =>
  c && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : fallback;

export function toSvg(objects: Obj[], measure: (s: string) => number): string {
  const b = bounds(objects);
  const byId = new Map(objects.map((o) => [o.id, o]));
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(b.w)}" height="${n(b.h)}" viewBox="${n(b.x)} ${n(b.y)} ${n(b.w)} ${n(b.h)}" font-family="system-ui, sans-serif">`,
    `<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" fill="#f7f8fd"/>`,
  ];
  const text = (x: number, y: number, s: string, extra = '') =>
    `<text x="${n(x)}" y="${n(y)}" font-size="16" fill="#1f2937" dominant-baseline="hanging"${extra}>${escapeXml(s)}</text>`;
  const block = (o: Obj, centre: boolean, pad: number) => {
    if (!o.text) return;
    const lines = wrapText(measure, o.text, o.w - pad * 2).slice(
      0,
      Math.max(1, Math.floor((o.h - pad * 2) / 21)),
    );
    let y = centre ? o.y + (o.h - lines.length * 21) / 2 : o.y + pad;
    for (const line of lines) {
      out.push(
        centre ? text(o.x + o.w / 2, y, line, ' text-anchor="middle"') : text(o.x + pad, y, line),
      );
      y += 21;
    }
  };
  const box = (o: Obj, rx: number, attrs: string) =>
    `<rect x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}" rx="${rx}" ${attrs}/>`;

  for (const o of drawOrder(objects)) {
    if (o.type === 'frame') {
      out.push(box(o, 10, 'fill="#64748b" fill-opacity="0.07" stroke="#94a3b8" stroke-width="2"'));
      const title = o.text.split('\n')[0];
      if (title) out.push(text(o.x + 10, o.y + FRAME_HEADER / 2 - 8, title, ' font-weight="600"'));
    } else if (o.type === 'connector') {
      const r = route(o, byId);
      const ang = Math.atan2(r.b.y - r.a.y, r.b.x - r.a.x);
      const tip = (d: number): Pt => ({
        x: r.b.x - 12 * Math.cos(ang + d),
        y: r.b.y - 12 * Math.sin(ang + d),
      });
      const [l, k] = [tip(-0.4), tip(0.4)];
      out.push(
        `<line x1="${n(r.a.x)}" y1="${n(r.a.y)}" x2="${n(r.b.x)}" y2="${n(r.b.y)}" stroke="#475569" stroke-width="2"/>`,
        `<polygon points="${n(r.b.x)},${n(r.b.y)} ${n(l.x)},${n(l.y)} ${n(k.x)},${n(k.y)}" fill="#475569"/>`,
      );
      const label = o.text.split('\n')[0];
      if (label)
        out.push(
          text((r.a.x + r.b.x) / 2, (r.a.y + r.b.y) / 2 - 8, label, ' text-anchor="middle"'),
        );
    } else if (o.type === 'sticky') {
      out.push(box(o, 6, `fill="${colour(o.color, '#fde68a')}"`));
      block(o, false, 12);
    } else if (o.type === 'rect') {
      out.push(
        box(o, 10, `fill="${colour(o.color, '#ffffff')}" stroke="#64748b" stroke-width="1.5"`),
      );
      block(o, true, 10);
    } else if (o.type === 'ellipse') {
      out.push(
        `<ellipse cx="${n(o.x + o.w / 2)}" cy="${n(o.y + o.h / 2)}" rx="${n(o.w / 2)}" ry="${n(o.h / 2)}" fill="${colour(o.color, '#ffffff')}" stroke="#64748b" stroke-width="1.5"/>`,
      );
      block(o, true, o.w * 0.15);
    } else {
      if (o.color) out.push(box(o, 0, `fill="${colour(o.color, 'none')}"`));
      block(o, false, 4);
    }
  }
  out.push('</svg>');
  return out.join('\n');
}

/** A one-page PDF showing one JPEG at the page's full size (in points). */
export function toPdf(
  jpeg: Uint8Array,
  px: { w: number; h: number },
  page: { w: number; h: number },
): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (p: string | Uint8Array) => {
    const bytes = typeof p === 'string' ? enc.encode(p) : p;
    parts.push(bytes);
    size += bytes.length;
  };
  // the cross-reference table at the end needs the byte offset of every object
  const object = (body: () => void) => {
    offsets.push(size);
    push(`${offsets.length} 0 obj\n`);
    body();
    push('\nendobj\n');
  };
  const stream = `q ${n(page.w)} 0 0 ${n(page.h)} 0 0 cm /I Do Q`;

  push('%PDF-1.4\n');
  object(() => push('<< /Type /Catalog /Pages 2 0 R >>'));
  object(() => push('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'));
  object(() =>
    push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(page.w)} ${n(page.h)}] /Resources << /XObject << /I 4 0 R >> >> /Contents 5 0 R >>`,
    ),
  );
  object(() => {
    push(
      `<< /Type /XObject /Subtype /Image /Width ${px.w} /Height ${px.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
    );
    push(jpeg);
    push('\nendstream');
  });
  object(() => push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`));
  const xref = size;
  push(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const o of offsets) push(`${String(o).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Draws the whole board (not just what is on screen) into a new canvas. */
function render(objects: Obj[]) {
  const b = bounds(objects);
  const k = exportScale(b);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(b.w * k);
  canvas.height = Math.ceil(b.h * k);
  const vp: Viewport = { x: -b.x * k, y: -b.y * k, k };
  draw(canvas.getContext('2d')!, {
    vp,
    width: canvas.width,
    height: canvas.height,
    dpr: 1,
    objects,
    selection: new Set(),
    editingId: null,
    cursors: [],
    draft: null,
    commentCounts: new Map(),
    showHandles: false,
    fullDetail: true,
  });
  return { canvas, b };
}

const toBlob = (c: HTMLCanvasElement, type: string) =>
  new Promise<Blob>((ok, fail) =>
    c.toBlob((b) => (b ? ok(b) : fail(new Error('the board is too large to export'))), type, 0.92),
  );

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export type Format = 'png' | 'svg' | 'pdf';

export async function exportBoard(objects: Obj[], format: Format): Promise<void> {
  if (format === 'svg') {
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = '16px system-ui, sans-serif';
    const svg = toSvg(objects, (s) => ctx.measureText(s).width);
    return save(new Blob([svg], { type: 'image/svg+xml' }), 'mirro-board.svg');
  }
  const { canvas, b } = render(objects);
  if (format === 'png') return save(await toBlob(canvas, 'image/png'), 'mirro-board.png');
  const jpeg = new Uint8Array(await (await toBlob(canvas, 'image/jpeg')).arrayBuffer());
  // 0.75 points per CSS pixel, within the 14,400 point page limit of PDF
  const s = Math.min(0.75, 14_400 / b.w, 14_400 / b.h);
  const pdf = toPdf(jpeg, { w: canvas.width, h: canvas.height }, { w: b.w * s, h: b.h * s });
  save(new Blob([pdf as BlobPart], { type: 'application/pdf' }), 'mirro-board.pdf');
}
