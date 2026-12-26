import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { mentionsIn } from './comments.js';
import { BoardModel, CommentsModel, LOCAL, diffText } from './model.js';
import { REMOTE_LIVE } from './provider.js';

describe('diffText', () => {
  it('finds the smallest middle edit', () => {
    expect(diffText('hello world', 'hello brave world')).toEqual({
      index: 6,
      del: 0,
      ins: 'brave ',
    });
    expect(diffText('abc', 'ac')).toEqual({ index: 1, del: 1, ins: '' });
    expect(diffText('same', 'same')).toEqual({ index: 4, del: 0, ins: '' });
  });
});

/** Connects two docs like a server would: every update from one is applied to the other. */
function link(a: Y.Doc, b: Y.Doc) {
  a.on('update', (u: Uint8Array, o: unknown) => o !== 'peer' && Y.applyUpdate(b, u, 'peer'));
  b.on('update', (u: Uint8Array, o: unknown) => o !== 'peer' && Y.applyUpdate(a, u, 'peer'));
}

describe('BoardModel', () => {
  it('creates, patches, brings to front, removes', () => {
    const m = new BoardModel(new Y.Doc());
    const a = m.create({ type: 'sticky', x: 1, y: 2, text: 'hi' });
    const b = m.create({ type: 'rect', x: 5, y: 5 });
    expect(m.get(a)).toMatchObject({ type: 'sticky', x: 1, y: 2, text: 'hi', w: 170, h: 130 });
    expect(m.get(b)!.z).toBeGreaterThan(m.get(a)!.z);
    m.bringToFront(a);
    expect(m.get(a)!.z).toBeGreaterThan(m.get(b)!.z);
    m.patchMany(new Map([[a, { x: 50 }]]));
    expect(m.get(a)).toMatchObject({ x: 50, y: 2 });
    m.remove([b]);
    expect(m.objects()).toHaveLength(1);
  });

  it("undo only reverts local edits, not a peer's", () => {
    const d1 = new Y.Doc();
    const d2 = new Y.Doc();
    link(d1, d2);
    const m1 = new BoardModel(d1);
    const m2 = new BoardModel(d2);
    const mine = m1.create({ type: 'sticky', x: 0, y: 0 });
    const theirs = m2.create({ type: 'rect', x: 9, y: 9 });
    m1.undo.undo();
    expect(m1.get(mine)).toBeUndefined();
    expect(m1.get(theirs)).toBeDefined();
    expect(m2.get(theirs)).toBeDefined();
  });

  it('merges concurrent field edits and concurrent typing (offline-style)', () => {
    const d1 = new Y.Doc();
    const d2 = new Y.Doc();
    const m1 = new BoardModel(d1);
    const id = m1.create({ type: 'sticky', x: 0, y: 0, text: 'base' });
    Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1));
    const m2 = new BoardModel(d2);
    // both replicas are disconnected and edit independently
    m1.patchMany(new Map([[id, { x: 100 }]]));
    m1.setText(id, 'base one');
    m2.patchMany(new Map([[id, { y: 200 }]]));
    m2.setText(id, 'two base');
    // reconnect: exchange state vectors / diffs
    Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1, Y.encodeStateVector(d2)));
    Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2, Y.encodeStateVector(d1)));
    const [o1, o2] = [m1.get(id)!, m2.get(id)!];
    expect(o1).toEqual(o2); // convergence
    expect(o1).toMatchObject({ x: 100, y: 200 }); // different fields: both survive
    expect(o1.text).toContain('one');
    expect(o1.text).toContain('two'); // concurrent typing: both survive
  });

  it('tags edits with the LOCAL origin', () => {
    const d = new Y.Doc();
    const m = new BoardModel(d);
    const origins: unknown[] = [];
    d.on('update', (_u: Uint8Array, o: unknown) => origins.push(o));
    m.create({ type: 'text', x: 0, y: 0 });
    expect(origins).toEqual([LOCAL]);
  });
});

describe('CommentsModel', () => {
  it('appends and trims', () => {
    const c = new CommentsModel(new Y.Doc());
    c.add('ann', 'x'.repeat(3000), 'obj1');
    expect(c.list()).toHaveLength(1);
    expect(c.list()[0]!.body.length).toBe(2000);
    expect(c.list()[0]!.objectId).toBe('obj1');
  });
});

describe('undoing an AI change', () => {
  /** A server doc and two editors; live updates arrive the way SyncProvider applies them. */
  function room() {
    const server = new Y.Doc();
    const tabs = [new Y.Doc(), new Y.Doc()];
    const models = tabs.map((d) => new BoardModel(d));
    server.on('update', (u: Uint8Array, from: unknown) => {
      for (const d of tabs)
        if (d !== from) Y.transact(d, () => Y.applyUpdate(d, u), REMOTE_LIVE, false);
    });
    for (const d of tabs)
      d.on('update', (u: Uint8Array, o: unknown) => {
        if (o !== REMOTE_LIVE) Y.applyUpdate(server, u, d);
      });
    /** What the sync service does for the worker: one transaction with the job id. */
    const ai = (noteId: string) =>
      server.transact(() => {
        const objs = server.getMap('objects') as Y.Map<Y.Map<unknown>>;
        objs.get(noteId)!.set('x', 500);
        const frame = new Y.Map<unknown>();
        objs.set('frame', frame);
        frame.set('type', 'frame');
        server.getMap('aijobs').set('job-1', true);
      });
    return { server, a: models[0]!, b: models[1]!, ai };
  }

  it('is undone for everyone by any editor, keeping their own work, and can be redone', () => {
    const { a, b, ai } = room();
    const note = a.create({ type: 'sticky', x: 1, y: 1 });
    ai(note);
    expect(b.get(note)!.x).toBe(500);
    b.undo.undo(); // b did not ask for it, and can still undo it
    for (const m of [a, b]) {
      expect(m.get(note)!.x).toBe(1);
      expect(m.get('frame')).toBeUndefined();
    }
    b.undo.redo();
    expect(a.get(note)!.x).toBe(500);
    expect(a.get('frame')).toBeDefined();
  });

  it("does not put another person's edit on the undo stack", () => {
    const { a, b } = room();
    a.create({ type: 'sticky', x: 1, y: 1 });
    expect(b.objects()).toHaveLength(1);
    expect(b.undo.undoStack).toHaveLength(0);
  });
});

describe('comment threads', () => {
  it('groups replies, resolves a thread and reopens it on a new reply', () => {
    const c = new CommentsModel(new Y.Doc());
    c.add('ann', 'root', 'obj1', { authorId: 'u1' });
    const root = c.list()[0]!.id;
    c.add('bob', 'reply', 'obj1', { parentId: root, mentions: ['u1'] });
    expect(c.threads()).toHaveLength(1);
    expect(c.threads()[0]!.replies.map((r) => r.body)).toEqual(['reply']);
    c.resolve(root, true);
    expect(c.threads()[0]!.resolved).toBe(true);
    c.add('ann', 'again', 'obj1', { parentId: root });
    expect(c.threads()[0]!.resolved).toBe(false);
  });

  it('finds mentions by name, longest first', () => {
    const people = [
      { id: '1', name: 'Ann' },
      { id: '2', name: 'Ann Lee' },
      { id: '3', name: 'Bo' },
    ];
    expect(mentionsIn('hi @ann lee and @Bo', people)).toEqual(['2', '3']);
    expect(mentionsIn('no one', people)).toEqual([]);
  });
});
