import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { decode, encode, RedisBus, type Bus, type Message } from './bus.js';
import { DocManager } from './docs.js';
import { MemoryStore } from './store.js';

/** Delivers to every other instance, one tick later, like a network. */
function hub() {
  const peers: { on: (m: Message) => void }[] = [];
  let down = false;
  const bus = (): Bus => {
    const me: { on: (m: Message) => void } = { on: () => {} };
    peers.push(me);
    return {
      publish: (m) => {
        if (down) return;
        for (const p of peers) if (p !== me) setImmediate(() => p.on(m));
      },
      subscribe: (on) => void (me.on = on),
      close: async () => {},
    };
  };
  return { bus, cut: (v: boolean) => (down = v) };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
};
const objects = (d: Y.Doc) => d.getMap('objects');
const B = '11111111-1111-4111-8111-111111111111';
const open: DocManager[] = [];
afterEach(async () => void (await Promise.all(open.splice(0).map((d) => d.shutdown()))));

async function pair(makeBus: () => Bus, store = new MemoryStore(), opts = {}) {
  const a = new DocManager(store, { bus: makeBus(), ...opts });
  const b = new DocManager(store, { bus: makeBus(), ...opts });
  open.push(a, b);
  return { store, a, b };
}

describe('two sync instances', () => {
  it('round-trips a message', () => {
    const m = { kind: 'update' as const, boardId: B, name: 'content' as const };
    const out = decode(encode('x', { ...m, payload: new Uint8Array([1, 2]) }));
    expect(out).toMatchObject({ ...m, from: 'x' });
    expect([...out.payload]).toEqual([1, 2]);
  });

  it('shares edits, and stores each edit once', async () => {
    const { a, b, store } = await pair(hub().bus);
    const [ea, eb] = [await a.get(B, 'content'), await b.get(B, 'content')];
    objects(ea.doc).set('one', 1);
    objects(eb.doc).set('two', 2);
    await until(() => objects(ea.doc).size === 2 && objects(eb.doc).size === 2);
    await Promise.all([a.flush(), b.flush()]);
    expect(store.updateCount(B, 'content')).toBe(2);
  });

  it('recovers what was lost while the bus was down', async () => {
    const h = hub();
    const { a, b } = await pair(h.bus, new MemoryStore(), { helloEveryMs: 30 });
    const [ea, eb] = [await a.get(B, 'content'), await b.get(B, 'content')];
    h.cut(true);
    objects(ea.doc).set('missed', 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(objects(eb.doc).size).toBe(0);
    h.cut(false);
    await until(() => objects(eb.doc).has('missed'));
  });

  it('never loses an unseen update when compacting', async () => {
    const h = hub();
    const { a, b, store } = await pair(h.bus, new MemoryStore(), { compactAfterUpdates: 3 });
    const [ea, eb] = [await a.get(B, 'content'), await b.get(B, 'content')];
    h.cut(true); // neither instance hears the other
    objects(eb.doc).set('from-b', 1);
    await b.flush();
    for (const k of ['a1', 'a2', 'a3']) objects(ea.doc).set(k, 1);
    await a.flush();
    const fresh = new DocManager(store);
    open.push(fresh);
    const loaded = await fresh.get(B, 'content');
    expect([...objects(loaded.doc).keys()].sort()).toEqual(['a1', 'a2', 'a3', 'from-b']);
  });

  it('closes sockets on every instance when access changes', async () => {
    const { a, b } = await pair(hub().bus);
    const eb = await b.get(B, 'content');
    let closed = 0;
    eb.conns.add({ close: () => closed++ });
    a.disconnect(B);
    await until(() => closed === 1);
    eb.conns.clear();
  });

  // runs when a real Redis is available (REDIS_TEST_URL)
  it.skipIf(!process.env.REDIS_TEST_URL)('works over a real Redis', async () => {
    const { a, b } = await pair(() => new RedisBus(process.env.REDIS_TEST_URL!));
    const [ea, eb] = [await a.get(B, 'content'), await b.get(B, 'content')];
    await new Promise((r) => setTimeout(r, 500)); // both subscribed
    objects(ea.doc).set('over-redis', 1);
    await until(() => objects(eb.doc).has('over-redis'));
  });
});
