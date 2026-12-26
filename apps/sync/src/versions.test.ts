import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { DocManager } from './docs.js';
import { MemoryStore } from './store.js';
import { createObject, deleteObject, listObjects, patchObject } from './objects.js';
import { restoreObjects } from './versions.js';

const B = '33333333-3333-3333-3333-333333333333';
const sticky = (text: string) => ({ type: 'sticky' as const, x: 0, y: 0, w: 100, h: 80, text });
const texts = (doc: Y.Doc) =>
  listObjects(doc)
    .map((o) => o.text as string)
    .sort();

describe('version history', () => {
  it('restores edited, deleted and added objects, keeping their ids', async () => {
    const docs = new DocManager(new MemoryStore(), { versionEveryMs: 1e9 });
    const entry = await docs.get(B, 'content');
    const a = createObject(entry.doc, sticky('a'));
    const b = createObject(entry.doc, sticky('b'));
    const v = await docs.checkpoint(entry, 'manual', 'two notes');

    patchObject(entry.doc, a, { text: 'a changed', x: 500 });
    deleteObject(entry.doc, b);
    createObject(entry.doc, sticky('c'));

    const saved = await docs.versions.get(B, v.id);
    restoreObjects(entry.doc, saved!.state, 'restore-1');
    expect(texts(entry.doc)).toEqual(['a', 'b']);
    expect(
      listObjects(entry.doc)
        .map((o) => o.id)
        .sort(),
    ).toEqual([a, b].sort());
    expect(listObjects(entry.doc).find((o) => o.id === a)?.x).toBe(0);
    expect(entry.doc.getMap('aijobs').has('restore-1')).toBe(true);
    await docs.flush();
  });

  it('a replica that edited offline still converges after a restore', async () => {
    const docs = new DocManager(new MemoryStore(), { versionEveryMs: 1e9 });
    const entry = await docs.get(B, 'content');
    createObject(entry.doc, sticky('a'));
    const v = await docs.checkpoint(entry, 'manual', 'one');
    createObject(entry.doc, sticky('b'));

    const offline = new Y.Doc();
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(entry.doc));
    createObject(offline, sticky('offline'));

    restoreObjects(entry.doc, (await docs.versions.get(B, v.id))!.state, 'restore-2');
    Y.applyUpdate(entry.doc, Y.encodeStateAsUpdate(offline));
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(entry.doc));
    expect(texts(entry.doc)).toEqual(['a', 'offline']);
    expect(texts(offline)).toEqual(texts(entry.doc));
    await docs.flush();
  });

  it('keeps an automatic version of the first edit and of whatever is left at shutdown', async () => {
    const store = new MemoryStore();
    const docs = new DocManager(store, { versionEveryMs: 1e9 });
    const entry = await docs.get(B, 'content');
    createObject(entry.doc, sticky('a'));
    await docs.flush();
    createObject(entry.doc, sticky('b'));
    await docs.shutdown();
    expect((await store.listVersions(B)).map((v) => v.objects)).toEqual([2, 1]);
  });
});
