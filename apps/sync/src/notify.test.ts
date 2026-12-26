import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { recipients, watchComments, type Notification } from './notify.js';

const ann = '11111111-1111-1111-1111-111111111111';
const bob = '22222222-2222-2222-2222-222222222222';
const cat = '33333333-3333-3333-3333-333333333333';

describe('comment notifications', () => {
  it('notifies mentioned people and the person replied to, never yourself or non-ids', () => {
    const all = [{ id: 'p', authorId: ann }];
    const c = { id: 'c', parentId: 'p', mentions: [cat, bob, 'x'] };
    expect(recipients(c, all, bob)).toEqual([
      [ann, 'reply'],
      [cat, 'mention'],
    ]);
  });

  it('fires only for changes made by a live connection', () => {
    const doc = new Y.Doc();
    const seen: Notification[] = [];
    const ws = {};
    watchComments(
      'board',
      doc,
      (o) => (o === ws ? bob : undefined),
      { add: async (n) => void seen.push(n) },
      () => undefined,
    );
    const arr = doc.getArray('comments');
    doc.transact(() => arr.push([{ id: '1', body: 'from disk', mentions: [ann] }]), 'load');
    doc.transact(() => arr.push([{ id: '2', body: 'hi @Ann', mentions: [ann] }]), ws);
    expect(seen.map((n) => [n.commentId, n.userId, n.kind])).toEqual([['2', ann, 'mention']]);
  });
});
