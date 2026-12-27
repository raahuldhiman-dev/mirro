import type { Awareness } from 'y-protocols/awareness';
import {
  frameMembers,
  handleAt,
  hitTest,
  drawOrder,
  resizeRect,
  toScreen,
  toWorld,
  zoomAt,
  type Handle,
  type Kind,
  type Obj,
  type Pt,
  type Viewport,
} from './geometry.js';
import { DEFAULTS, type BoardModel } from './model.js';
import { draw, type Draft, type RemoteCursor } from './render.js';

export type Tool = 'select' | Exclude<Kind, 'connector'> | 'connector';

export interface CanvasOptions {
  canvas: HTMLCanvasElement;
  host: HTMLElement;
  model: BoardModel;
  awareness: Awareness;
  canEdit: boolean;
  onTool: (t: Tool) => void;
  onSelection: (ids: string[]) => void;
}

type Mode =
  | { m: 'idle' }
  | { m: 'pan'; sx: number; sy: number; vp: Viewport }
  | { m: 'move'; start: Pt; origins: Map<string, Pt>; dx: number; dy: number; moved: boolean }
  | { m: 'resize'; id: string; handle: Handle; start: Pt; orig: Obj; dx: number; dy: number }
  | { m: 'draft' };

const TOOL_KEYS: Record<string, Tool> = {
  v: 'select',
  n: 'sticky',
  r: 'rect',
  e: 'ellipse',
  t: 'text',
  c: 'connector',
  f: 'frame',
};

/**
 * Owns the viewport, pointer/keyboard interaction and the inline text editor. All document
 * changes go through BoardModel (Yjs transactions); this class never holds its own copy of
 * the objects, so remote edits and local edits take exactly the same path to the screen.
 */
export class CanvasController {
  vp: Viewport = { x: 0, y: 0, k: 1 };
  tool: Tool = 'select';
  selection = new Set<string>();
  private ctx: CanvasRenderingContext2D;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private mode: Mode = { m: 'idle' };
  private draft: Draft | null = null;
  private editing: { id: string; ta: HTMLTextAreaElement } | null = null;
  private commentCounts = new Map<string, number>();
  private raf = 0;
  private pending = false; // a move/resize flush is queued
  private spaceDown = false;
  private cursorSent = 0;
  private peersVisible = true;
  private unsubs: (() => void)[] = [];

  constructor(private o: CanvasOptions) {
    this.ctx = o.canvas.getContext('2d')!;
    const c = o.canvas;
    c.style.touchAction = 'none';
    const on = <E extends Event>(
      t: EventTarget,
      type: string,
      fn: (e: E) => void,
      opts?: AddEventListenerOptions,
    ) => {
      t.addEventListener(type, fn as unknown as EventListener, opts);
      this.unsubs.push(() => t.removeEventListener(type, fn as unknown as EventListener, opts));
    };
    on(c, 'pointerdown', (e: PointerEvent) => this.down(e));
    on(c, 'pointermove', (e: PointerEvent) => this.move(e));
    on(c, 'pointerup', (e: PointerEvent) => this.up(e));
    on(c, 'pointercancel', () => this.cancel());
    on(c, 'dblclick', (e: MouseEvent) => this.dbl(e));
    on(c, 'wheel', (e: WheelEvent) => this.wheel(e), { passive: false });
    on(window, 'keydown', (e: KeyboardEvent) => this.key(e));
    on(window, 'keyup', (e: KeyboardEvent) => {
      if (e.code === 'Space') this.spaceDown = false;
    });
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(o.host);
    this.unsubs.push(() => ro.disconnect());
    this.unsubs.push(o.model.onChange(() => this.onModelChange()));
    const aw = () => this.invalidate();
    o.awareness.on('change', aw);
    this.unsubs.push(() => o.awareness.off('change', aw));
    this.resize();
    this.vp = { x: this.width / 2, y: this.height / 2, k: 1 };
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.closeEditor();
    this.unsubs.forEach((f) => f());
  }

  // ---------- public commands ----------
  setTool(t: Tool) {
    if (!this.o.canEdit && t !== 'select') t = 'select';
    this.tool = t;
    this.o.onTool(t);
    this.o.canvas.style.cursor = t === 'select' ? '' : 'crosshair';
  }

  /** Peers are hidden while we are offline (their cursors would be stale). */
  setPeersVisible(v: boolean) {
    this.peersVisible = v;
    this.invalidate();
  }

  setCommentCounts(m: Map<string, number>) {
    this.commentCounts = m;
    this.invalidate();
  }

  select(ids: string[]) {
    this.selection = new Set(ids);
    this.o.onSelection(ids);
    this.invalidate();
  }

  deleteSelection() {
    if (!this.o.canEdit || this.selection.size === 0) return;
    this.o.model.remove([...this.selection]);
    this.select([]);
  }

  setColor(color: string) {
    if (!this.o.canEdit) return;
    this.o.model.patchMany(new Map([...this.selection].map((id) => [id, { color }])));
  }

  zoomBy(f: number) {
    this.vp = zoomAt(this.vp, this.width / 2, this.height / 2, f);
    this.closeEditor();
    this.invalidate();
  }

  /** `rightInset`: pixels covered by an open side panel, so the content is centred in what is visible. */
  fit(rightInset = 0) {
    const objs = this.o.model.objects().filter((o) => o.type !== 'connector' || o.w || o.h);
    if (!objs.length) {
      this.vp = { x: this.width / 2, y: this.height / 2, k: 1 };
      return this.invalidate();
    }
    const x1 = Math.min(...objs.map((o) => o.x));
    const y1 = Math.min(...objs.map((o) => o.y));
    const x2 = Math.max(...objs.map((o) => o.x + o.w));
    const y2 = Math.max(...objs.map((o) => o.y + o.h));
    const pad = 80;
    const inset = this.width > 720 ? 76 : 0; // the floating tool rail covers the left edge on desktop
    const usable = this.width - inset - rightInset;
    const k = Math.min(
      1.5,
      Math.max(0.1, Math.min(usable / (x2 - x1 + pad * 2), this.height / (y2 - y1 + pad * 2))),
    );
    this.vp = {
      k,
      x: inset + usable / 2 - ((x1 + x2) / 2) * k,
      y: this.height / 2 - ((y1 + y2) / 2) * k,
    };
    this.closeEditor();
    this.invalidate();
  }

  centerOn(o: Obj) {
    this.vp = {
      ...this.vp,
      x: this.width / 2 - (o.x + o.w / 2) * this.vp.k,
      y: this.height / 2 - (o.y + o.h / 2) * this.vp.k,
    };
    this.invalidate();
  }

  /** World coordinates of the middle of what is on screen. */
  viewCentre(): Pt {
    return toWorld(this.vp, this.width / 2, this.height / 2);
  }

  editText(id: string) {
    if (!this.o.canEdit) return;
    const o = this.o.model.get(id);
    if (o) this.openEditor(o);
  }

  invalidate() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  // ---------- internals ----------
  private resize() {
    const r = this.o.host.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.width = Math.max(1, Math.floor(r.width));
    this.height = Math.max(1, Math.floor(r.height));
    this.o.canvas.width = this.width * this.dpr;
    this.o.canvas.height = this.height * this.dpr;
    this.o.canvas.style.width = this.width + 'px';
    this.o.canvas.style.height = this.height + 'px';
    this.invalidate();
  }

  private onModelChange() {
    // drop selected ids that no longer exist (deleted locally or remotely)
    const ids = new Set(this.o.model.objects().map((o) => o.id));
    const before = this.selection.size;
    for (const id of [...this.selection]) if (!ids.has(id)) this.selection.delete(id);
    if (this.selection.size !== before) this.o.onSelection([...this.selection]);
    if (this.editing) {
      const o = this.o.model.get(this.editing.id);
      if (!o) this.closeEditor();
      else if (o.text !== this.editing.ta.value) {
        const ta = this.editing.ta;
        const { selectionStart: s, selectionEnd: e } = ta;
        ta.value = o.text; // someone else typed in the same text: take the merged result
        ta.setSelectionRange(Math.min(s, o.text.length), Math.min(e, o.text.length));
      }
    }
    this.invalidate();
  }

  private render() {
    const m = this.o.model;
    const cursors: RemoteCursor[] = [];
    this.o.awareness.getStates().forEach((st, id) => {
      if (id === this.o.awareness.clientID || !this.peersVisible) return;
      const u = st.user as { name: string; color: string } | undefined;
      const c = st.cursor as Pt | null | undefined;
      if (u && c) cursors.push({ name: u.name, color: u.color, x: c.x, y: c.y });
    });
    draw(this.ctx, {
      vp: this.vp,
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      objects: m.objects(),
      selection: this.selection,
      editingId: this.editing?.id ?? null,
      cursors,
      draft: this.draft,
      commentCounts: this.commentCounts,
      showHandles: this.o.canEdit && this.mode.m !== 'move',
    });
    if (this.editing) this.placeEditor();
  }

  private pos(e: { clientX: number; clientY: number }) {
    const r = this.o.canvas.getBoundingClientRect();
    return { sx: e.clientX - r.left, sy: e.clientY - r.top };
  }

  private down(e: PointerEvent) {
    if (this.editing) this.closeEditor();
    const { sx, sy } = this.pos(e);
    const w = toWorld(this.vp, sx, sy);
    this.o.canvas.setPointerCapture(e.pointerId);
    const m = this.o.model;

    if (e.button === 1 || this.spaceDown) {
      this.mode = { m: 'pan', sx, sy, vp: this.vp };
      return;
    }
    const ordered = drawOrder(m.objects());

    if (this.tool === 'connector' && this.o.canEdit) {
      const hit = hitTest(
        ordered.filter((o) => o.type !== 'connector'),
        w,
        this.vp.k,
      );
      if (hit) {
        this.draft = { kind: 'connector', fromId: hit.id, a: w, b: w };
        this.mode = { m: 'draft' };
      }
      return;
    }
    if (this.tool !== 'select' && this.o.canEdit) {
      this.draft = { kind: 'shape', type: this.tool as Kind, a: w, b: w };
      this.mode = { m: 'draft' };
      return;
    }

    // select tool: resize handle of the single selected object?
    if (this.o.canEdit && this.selection.size === 1) {
      const sel = m.get([...this.selection][0]!);
      const h = sel && handleAt(sel, w, this.vp.k);
      if (sel && h) {
        this.mode = { m: 'resize', id: sel.id, handle: h, start: w, orig: sel, dx: 0, dy: 0 };
        return;
      }
    }
    const hit = hitTest(ordered, w, this.vp.k);
    if (hit) {
      if (e.shiftKey) {
        if (!this.selection.delete(hit.id)) this.selection.add(hit.id);
      } else if (!this.selection.has(hit.id)) this.selection = new Set([hit.id]);
      this.o.onSelection([...this.selection]);
      this.invalidate();
      const movable =
        this.o.canEdit &&
        [...this.selection].every((id) => {
          const o = m.get(id);
          return o && (o.type !== 'connector' || (!o.from && !o.to));
        });
      if (movable) {
        const origins = new Map<string, Pt>();
        for (const id of this.selection) {
          const o = m.get(id)!;
          origins.set(id, { x: o.x, y: o.y });
          if (o.type === 'frame') {
            for (const mid of frameMembers(o, m.objects())) {
              const mo = m.get(mid)!;
              if (!origins.has(mid)) origins.set(mid, { x: mo.x, y: mo.y });
            }
          }
        }
        this.mode = { m: 'move', start: w, origins, dx: 0, dy: 0, moved: false };
        return;
      }
    } else {
      this.select([]);
    }
    this.mode = { m: 'pan', sx, sy, vp: this.vp };
  }

  private move(e: PointerEvent) {
    const { sx, sy } = this.pos(e);
    const w = toWorld(this.vp, sx, sy);
    this.sendCursor(w);
    const md = this.mode;
    if (md.m === 'pan') {
      this.vp = { ...md.vp, x: md.vp.x + (sx - md.sx), y: md.vp.y + (sy - md.sy) };
      this.invalidate();
    } else if (md.m === 'move') {
      md.dx = w.x - md.start.x;
      md.dy = w.y - md.start.y;
      if (Math.hypot(md.dx, md.dy) * this.vp.k > 3) md.moved = true;
      if (md.moved) this.queueFlush();
    } else if (md.m === 'resize') {
      md.dx = w.x - md.start.x;
      md.dy = w.y - md.start.y;
      this.queueFlush();
    } else if (md.m === 'draft' && this.draft) {
      this.draft.b = w;
      if (this.draft.kind === 'connector') {
        const hit = hitTest(
          drawOrder(this.o.model.objects()).filter((o) => o.type !== 'connector'),
          w,
          this.vp.k,
        );
        this.draft.hoverId = hit && hit.id !== this.draft.fromId ? hit.id : undefined;
      }
      this.invalidate();
    }
  }

  /** At most one document transaction per animation frame while dragging (one network message). */
  private queueFlush() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.flush();
    });
  }

  private flush() {
    const md = this.mode;
    if (md.m === 'move') {
      const patches = new Map<string, { x: number; y: number }>();
      for (const [id, p] of md.origins)
        patches.set(id, { x: Math.round(p.x + md.dx), y: Math.round(p.y + md.dy) });
      this.o.model.patchMany(patches);
    } else if (md.m === 'resize') {
      const r = resizeRect(md.orig, md.handle, md.dx, md.dy);
      this.o.model.patchMany(
        new Map([
          [
            md.id,
            { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) },
          ],
        ]),
      );
    }
  }

  private up(e: PointerEvent) {
    const md = this.mode;
    if (md.m === 'move' && md.moved) {
      this.flush();
      const first = [...md.origins.keys()][0];
      if (first && this.selection.size === 1) this.o.model.bringToFront(first);
    } else if (md.m === 'resize') this.flush();
    else if (md.m === 'draft' && this.draft) this.finishDraft(e);
    this.mode = { m: 'idle' };
    this.draft = null;
    this.invalidate();
  }

  private cancel() {
    this.mode = { m: 'idle' };
    this.draft = null;
    this.invalidate();
  }

  private finishDraft(e: PointerEvent) {
    const d = this.draft!;
    const m = this.o.model;
    if (d.kind === 'connector') {
      const { sx, sy } = this.pos(e);
      const w = toWorld(this.vp, sx, sy);
      const to = hitTest(
        drawOrder(m.objects()).filter((o) => o.type !== 'connector'),
        w,
        this.vp.k,
      );
      const from = d.fromId ? m.get(d.fromId) : undefined;
      if (to && from && to.id !== from.id) {
        const id = m.create({
          type: 'connector',
          x: from.x + from.w / 2,
          y: from.y + from.h / 2,
          w: to.x + to.w / 2 - (from.x + from.w / 2),
          h: to.y + to.h / 2 - (from.y + from.h / 2),
          from: from.id,
          to: to.id,
        });
        this.select([id]);
      }
      this.setTool('select');
      return;
    }
    const type = d.type!;
    const def = DEFAULTS[type];
    const dragged = Math.hypot(d.b.x - d.a.x, d.b.y - d.a.y) * this.vp.k > 8;
    const x = dragged ? Math.min(d.a.x, d.b.x) : d.a.x - def.w / 2;
    const y = dragged ? Math.min(d.a.y, d.b.y) : d.a.y - def.h / 2;
    const w = dragged ? Math.max(24, Math.abs(d.b.x - d.a.x)) : def.w;
    const h = dragged ? Math.max(24, Math.abs(d.b.y - d.a.y)) : def.h;
    const id = m.create({
      type,
      x: Math.round(x),
      y: Math.round(y),
      w: Math.round(w),
      h: Math.round(h),
    });
    this.select([id]);
    this.setTool('select');
    const o = m.get(id);
    if (o) this.openEditor(o);
  }

  private dbl(e: MouseEvent) {
    if (!this.o.canEdit) return;
    const { sx, sy } = this.pos(e);
    const w = toWorld(this.vp, sx, sy);
    const hit = hitTest(drawOrder(this.o.model.objects()), w, this.vp.k);
    if (hit) {
      this.select([hit.id]);
      this.openEditor(hit);
    } else {
      const d = DEFAULTS.sticky;
      const id = this.o.model.create({
        type: 'sticky',
        x: Math.round(w.x - d.w / 2),
        y: Math.round(w.y - d.h / 2),
      });
      this.select([id]);
      this.openEditor(this.o.model.get(id)!);
    }
  }

  private wheel(e: WheelEvent) {
    e.preventDefault();
    const { sx, sy } = this.pos(e);
    this.closeEditor();
    if (e.ctrlKey || e.metaKey) this.vp = zoomAt(this.vp, sx, sy, Math.exp(-e.deltaY * 0.01));
    else this.vp = { ...this.vp, x: this.vp.x - e.deltaX, y: this.vp.y - e.deltaY };
    this.invalidate();
  }

  private sendCursor(w: Pt) {
    const now = performance.now();
    if (now - this.cursorSent < 40) return;
    this.cursorSent = now;
    this.o.awareness.setLocalStateField('cursor', { x: Math.round(w.x), y: Math.round(w.y) });
  }

  private key(e: KeyboardEvent) {
    const t = e.target as HTMLElement | null;
    const typing =
      !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    const mod = e.ctrlKey || e.metaKey;
    const m = this.o.model;
    if (mod && (e.key === 'z' || e.key === 'Z' || e.key === 'y')) {
      if (!this.o.canEdit) return;
      e.preventDefault(); // also while typing: the browser's own undo would fight the CRDT
      if (e.key === 'y' || e.shiftKey) m.undo.redo();
      else m.undo.undo();
      return;
    }
    if (typing) {
      if (e.key === 'Escape') (t as HTMLElement).blur();
      return;
    }
    if (mod && (e.key === 'a' || e.key === 'A')) {
      e.preventDefault(); // otherwise the browser selects the whole page
      this.select(m.objects().map((o) => o.id));
      return;
    }
    if (e.code === 'Space') {
      this.spaceDown = true;
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      this.setTool('select');
      this.select([]);
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && this.selection.size) {
      e.preventDefault();
      this.deleteSelection();
    } else if (e.key === '+' || e.key === '=') this.zoomBy(1.2);
    else if (e.key === '-') this.zoomBy(1 / 1.2);
    else if (e.key === '0') this.fit();
    else if (e.key.startsWith('Arrow') && this.selection.size && this.o.canEdit) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      const patches = new Map<string, { x: number; y: number }>();
      for (const id of this.selection) {
        const o = m.get(id);
        if (o) patches.set(id, { x: o.x + dx, y: o.y + dy });
      }
      m.patchMany(patches);
    } else if (!mod && !e.altKey && TOOL_KEYS[e.key.toLowerCase()])
      this.setTool(TOOL_KEYS[e.key.toLowerCase()]!);
  }

  // ---------- inline text editor ----------
  private openEditor(o: Obj) {
    this.closeEditor();
    const ta = document.createElement('textarea');
    ta.className = 'editor';
    ta.maxLength = 10_000;
    ta.value = o.text;
    ta.setAttribute('aria-label', 'Edit text');
    this.o.host.appendChild(ta);
    ta.addEventListener('input', () => this.o.model.setText(o.id, ta.value));
    ta.addEventListener('blur', () => {
      if (this.editing?.ta === ta) this.closeEditor();
    });
    this.editing = { id: o.id, ta };
    this.placeEditor();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    this.invalidate();
  }

  private placeEditor() {
    if (!this.editing) return;
    const o = this.o.model.get(this.editing.id);
    if (!o) return this.closeEditor();
    const ta = this.editing.ta;
    const isConn = o.type === 'connector';
    const rect = isConn ? { x: o.x + o.w / 2 - 80, y: o.y + o.h / 2 - 16, w: 160, h: 32 } : o;
    const p = toScreen(this.vp, rect.x, rect.y);
    ta.style.left = p.x + 'px';
    ta.style.top = p.y + 'px';
    ta.style.width = rect.w * this.vp.k + 'px';
    ta.style.height = (o.type === 'frame' ? 30 : rect.h) * this.vp.k + 'px';
    ta.style.fontSize = 16 * this.vp.k + 'px';
    ta.style.lineHeight = 21 * this.vp.k + 'px';
    ta.style.textAlign = o.type === 'rect' || o.type === 'ellipse' || isConn ? 'center' : 'left';
    ta.style.padding = (o.type === 'sticky' ? 12 : 8) * this.vp.k + 'px';
  }

  private closeEditor() {
    if (!this.editing) return;
    const { ta } = this.editing;
    this.editing = null;
    ta.remove();
    this.invalidate();
  }
}
