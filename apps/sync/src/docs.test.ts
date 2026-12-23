import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { DocManager } from './docs.js';
import { MemoryStore } from './store.js';

const B = '11111111-1111-1111-1111-111111111111';

describe('DocManager persistence', () => {
  it('survives a restart: snapshot + tail rebuild identical state', async () => {
    const store = new MemoryStore();
    const a = new DocManager(store, { compactAfterUpdates: 5 });
    const e = await a.get(B, 'content');
    for (let i = 0; i < 12; i++) e.doc.getMap('objects').set(`o${i}`, i);
    await a.flush();

    expect(store.updateCount(B, 'content')).toBeLessThan(5); // compaction folded history

    const b = new DocManager(store); // "restarted" server, same store
    const e2 = await b.get(B, 'content');
    expect(e2.doc.getMap('objects').toJSON()).toEqual(e.doc.getMap('objects').toJSON());
  });

  it('drop disconnects everyone and forgets the docs after pending writes finish', async () => {
    const store = new MemoryStore();
    const m = new DocManager(store);
    const e = await m.get(B, 'content');
    const closed: [number, string][] = [];
    e.conns.add({ close: (code: number, why: string) => closed.push([code, why]) });
    e.doc.getMap('objects').set('o1', 1);
    await m.drop(B);
    expect(closed).toEqual([[4404, 'board deleted']]);
    expect(m.size).toBe(0);
    expect(store.updateCount(B, 'content')).toBe(1); // the write queued before the drop was kept
  });

  it('loads concurrently requested docs once', async () => {
    const m = new DocManager(new MemoryStore());
    const [x, y] = await Promise.all([m.get(B, 'content'), m.get(B, 'content')]);
    expect(x).toBe(y);
  });

  it('keeps content and comments docs separate', async () => {
    const m = new DocManager(new MemoryStore());
    const c = await m.get(B, 'content');
    const k = await m.get(B, 'comments');
    c.doc.getMap('objects').set('a', 1);
    expect(k.doc.getMap('objects').size).toBe(0);
  });

  it('evicts idle docs only after flushing', async () => {
    const store = new MemoryStore();
    const m = new DocManager(store, { idleMs: 10 });
    const e = await m.get(B, 'content');
    e.doc.getMap('objects').set('a', 1);
    await m.evictIdle(Date.now() + 1000);
    expect(m.size).toBe(0);
    const again = await new DocManager(store).get(B, 'content');
    expect(again.doc.getMap('objects').get('a')).toBe(1);
  });

  it('merges two replicas that edited offline (CRDT sanity)', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    a.getMap('objects').set('s', new Y.Map());
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    (a.getMap('objects').get('s') as Y.Map<unknown>).set('x', 10);
    (b.getMap('objects').get('s') as Y.Map<unknown>).set('color', 'red');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(a.getMap('objects').toJSON()).toEqual(b.getMap('objects').toJSON());
    expect(a.getMap('objects').toJSON()).toEqual({ s: { x: 10, color: 'red' } });
  });
});
