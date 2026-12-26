import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { critiqueOutput } from '@mirro/shared';
import { critique } from './fallback.js';
import { planCritique } from './plan.js';
import { applyAiComments } from '../../sync/src/objects.js';

const items = [
  { id: 'c', type: 'ellipse', text: 'Client' },
  { id: 's', type: 'rect', text: 'API service' },
  { id: 'd', type: 'rect', text: 'Database' },
];

describe('design critique', () => {
  it('finds the obvious gaps and pins them to real objects', () => {
    const out = critiqueOutput.parse(critique(items, [{ from: 'Client', to: 'Database' }]));
    const comments = planCritique(out, new Set(items.map((i) => i.id)));
    expect(comments.some((c) => c.body.includes('Single database') && c.objectId === 'd')).toBe(
      true,
    );
    expect(comments.some((c) => c.body.includes('directly') && c.objectId === 'c')).toBe(true);
  });

  it('drops targets that are not on the board', () => {
    const comments = planCritique(
      { overview: 'ok', findings: [{ targetId: 'nope', severity: 'low', text: 'x' }] },
      new Set(['d']),
    );
    expect(comments[1]).not.toHaveProperty('objectId');
  });

  it('posts once per job, and a new review replaces old comments but keeps discussed ones', () => {
    const doc = new Y.Doc();
    const arr = doc.getArray<{ id: string; body: string; parentId?: string }>('comments');
    applyAiComments(doc, { jobId: '1', comments: [{ body: 'first' }, { body: 'discussed' }] });
    expect(applyAiComments(doc, { jobId: '1', comments: [{ body: 'again' }] }).applied).toBe(false);
    arr.push([{ id: 'r', body: 'reply', parentId: arr.get(1).id }]);
    applyAiComments(doc, { jobId: '2', comments: [{ body: 'second' }] });
    expect(arr.toArray().map((c) => c.body)).toEqual(['discussed', 'reply', 'second']);
  });
});
