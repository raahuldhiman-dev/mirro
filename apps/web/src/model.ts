import * as Y from 'yjs';
import type { Kind, Obj } from './geometry.js';
import { REMOTE_LIVE } from './provider.js';
import type { Spec } from './templates.js';

/** Origin tag for edits made by this tab. Undo covers these and AI changes, never a person's. */
export const LOCAL = Symbol('local');

export const DEFAULTS: Record<Kind, { w: number; h: number; color?: string }> = {
  sticky: { w: 170, h: 130, color: '#fde68a' },
  rect: { w: 170, h: 100 },
  ellipse: { w: 170, h: 100 },
  text: { w: 220, h: 44 },
  connector: { w: 0, h: 0 },
  frame: { w: 420, h: 300 },
};

/** Index of the longest common prefix/suffix, so a text edit becomes one small Y.Text change. */
export function diffText(a: string, b: string) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  return { index: s, del: ea - s, ins: b.slice(s, eb) };
}

/**
 * Typed view over the `objects` Y.Map (id -> Y.Map of fields). Same shape the sync server's
 * REST endpoints write, so objects created by the test hooks appear here live.
 * Every mutation is a transaction tagged LOCAL.
 */
export class BoardModel {
  readonly map: Y.Map<Y.Map<unknown>>;
  readonly undo: Y.UndoManager;
  private cache: Obj[] | null = null;
  private listeners = new Set<() => void>();

  /** `canEdit`: editors can undo AI changes; a read-only tab must never alter its own copy. */
  constructor(
    readonly doc: Y.Doc,
    canEdit = true,
  ) {
    this.map = doc.getMap('objects') as Y.Map<Y.Map<unknown>>;
    // The AI's batch also writes its job id to `aijobs` in the same transaction: that marks it.
    const jobs = doc.getMap('aijobs');
    const isAi = (t: Y.Transaction) =>
      canEdit && t.origin === REMOTE_LIVE && (t.changed as Map<unknown, unknown>).has(jobs);
    this.undo = new Y.UndoManager(this.map, {
      trackedOrigins: new Set([LOCAL, REMOTE_LIVE]),
      captureTransaction: (t) => {
        if (t.origin !== REMOTE_LIVE) return true;
        if (!isAi(t)) return false; // another person's edit
        this.undo.stopCapturing(); // the AI change is its own undo step
        return true;
      },
      captureTimeout: 400,
    });
    doc.on('afterTransaction', (t: Y.Transaction) => {
      if (isAi(t)) this.undo.stopCapturing();
    });
    this.map.observeDeep(() => {
      this.cache = null;
      this.listeners.forEach((f) => f());
    });
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  objects(): Obj[] {
    if (this.cache) return this.cache;
    const out: Obj[] = [];
    this.map.forEach((m, id) => {
      const t = m.get('text');
      const type = m.get('type') as Kind;
      if (!type) return;
      out.push({
        id,
        type,
        x: num(m.get('x')),
        y: num(m.get('y')),
        w: num(m.get('w')),
        h: num(m.get('h')),
        z: num(m.get('z')),
        text: t instanceof Y.Text ? t.toString() : '',
        color: str(m.get('color')),
        from: str(m.get('from')),
        to: str(m.get('to')),
      });
    });
    return (this.cache = out);
  }

  private index = new WeakMap<Obj[], Map<string, Obj>>();
  get(id: string): Obj | undefined {
    const all = this.objects();
    let byId = this.index.get(all);
    if (!byId) this.index.set(all, (byId = new Map(all.map((o) => [o.id, o]))));
    return byId.get(id);
  }

  create(p: Partial<Obj> & { type: Kind; x: number; y: number }): string {
    const id = crypto.randomUUID();
    const d = DEFAULTS[p.type];
    this.doc.transact(() => {
      let z = 0;
      this.map.forEach((m) => {
        const mz = m.get('z');
        if (typeof mz === 'number' && mz > z) z = mz;
      });
      const m = new Y.Map<unknown>();
      this.map.set(id, m);
      m.set('type', p.type);
      m.set('x', p.x);
      m.set('y', p.y);
      m.set('w', p.w ?? d.w);
      m.set('h', p.h ?? d.h);
      m.set('z', z + 1);
      const color = p.color ?? d.color;
      if (color) m.set('color', color);
      if (p.from) m.set('from', p.from);
      if (p.to) m.set('to', p.to);
      const t = new Y.Text();
      m.set('text', t);
      if (p.text) t.insert(0, p.text);
    }, LOCAL);
    return id;
  }

  /** A whole template in ONE transaction: one network message and one undo step. */
  insert(specs: Spec[], at: { x: number; y: number }): string[] {
    const ids: string[] = [];
    this.doc.transact(() => {
      for (const { join, x, y, ...rest } of specs)
        ids.push(
          this.create({
            ...rest,
            x: at.x + x,
            y: at.y + y,
            ...(join ? { from: ids[join[0]]!, to: ids[join[1]]! } : {}),
          }),
        );
    }, LOCAL);
    return ids;
  }

  /** Several field updates across several objects in ONE transaction (one network message). */
  patchMany(patches: Map<string, Partial<Pick<Obj, 'x' | 'y' | 'w' | 'h' | 'color'>>>) {
    this.doc.transact(() => {
      for (const [id, p] of patches) {
        const m = this.map.get(id);
        if (!m) continue;
        for (const [k, v] of Object.entries(p)) if (v !== undefined) m.set(k, v);
      }
    }, LOCAL);
  }

  setText(id: string, next: string) {
    const m = this.map.get(id);
    const t = m?.get('text');
    if (!(t instanceof Y.Text)) return;
    const cur = t.toString();
    if (cur === next) return;
    const d = diffText(cur, next);
    this.doc.transact(() => {
      if (d.del) t.delete(d.index, d.del);
      if (d.ins) t.insert(d.index, d.ins);
    }, LOCAL);
  }

  bringToFront(id: string) {
    const m = this.map.get(id);
    if (!m) return;
    let z = 0;
    this.map.forEach((o) => {
      const mz = o.get('z');
      if (typeof mz === 'number' && mz > z) z = mz;
    });
    if (num(m.get('z')) < z) this.doc.transact(() => m.set('z', z + 1), LOCAL);
  }

  remove(ids: string[]) {
    this.doc.transact(() => ids.forEach((id) => this.map.delete(id)), LOCAL);
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export interface Comment {
  id: string;
  objectId?: string;
  author: string;
  /** Account id of the author, so a reply can notify them. Absent for guests and the AI. */
  authorId?: string;
  body: string;
  ts: number;
  /** Set on replies: the first comment of the thread. */
  parentId?: string;
  /** Account ids named with @ in the body. */
  mentions?: string[];
}

export interface Thread {
  root: Comment;
  replies: Comment[];
  resolved: boolean;
}

/** Comments live in their own Y.Doc so commenters never need write access to board content. */
export class CommentsModel {
  readonly arr: Y.Array<Comment>;
  /** Thread id -> resolved. A separate map, so resolving never rewrites a comment. */
  private done: Y.Map<boolean>;
  private listeners = new Set<() => void>();
  constructor(readonly doc: Y.Doc) {
    this.arr = doc.getArray<Comment>('comments');
    this.done = doc.getMap<boolean>('resolved');
    const changed = () => this.listeners.forEach((f) => f());
    this.arr.observe(changed);
    this.done.observe(changed);
  }
  onChange(fn: () => void) {
    this.listeners.add(fn);
  }
  list(): Comment[] {
    return this.arr.toArray();
  }
  /** Threads in the order they were started. A reply whose thread is gone starts its own. */
  threads(): Thread[] {
    const all = this.list();
    const out = new Map<string, Thread>();
    for (const c of all)
      if (!c.parentId) out.set(c.id, { root: c, replies: [], resolved: !!this.done.get(c.id) });
    for (const c of all) {
      if (!c.parentId) continue;
      const t = out.get(c.parentId);
      if (t) t.replies.push(c);
      else out.set(c.id, { root: c, replies: [], resolved: !!this.done.get(c.id) });
    }
    return [...out.values()];
  }
  add(
    author: string,
    body: string,
    objectId?: string,
    extra: { parentId?: string; authorId?: string; mentions?: string[] } = {},
  ) {
    const c: Comment = {
      id: crypto.randomUUID(),
      author,
      body: body.slice(0, 2000),
      ts: Date.now(),
    };
    if (objectId) c.objectId = objectId;
    if (extra.parentId) c.parentId = extra.parentId;
    if (extra.authorId) c.authorId = extra.authorId;
    if (extra.mentions?.length) c.mentions = extra.mentions.slice(0, 10);
    this.doc.transact(() => {
      this.arr.push([c]);
      if (c.parentId) this.done.delete(c.parentId); // a new reply reopens the thread
    });
  }
  resolve(threadId: string, resolved: boolean) {
    if (resolved) this.done.set(threadId, true);
    else this.done.delete(threadId);
  }
}
