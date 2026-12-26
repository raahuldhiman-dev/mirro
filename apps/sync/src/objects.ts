import * as Y from 'yjs';
import { randomUUID } from 'node:crypto';
import {
  MAX_OBJECTS_PER_BOARD,
  type BatchBody,
  type CommentsBody,
  type CreateObjectInput,
  type PatchObjectInput,
} from '@mirro/shared';

/**
 * Board objects live in `content.getMap('objects')`: id -> Y.Map of fields.
 * One Y.Map per object (not one JSON blob) so two people changing different fields of the
 * same object both win. `text` is a Y.Text so concurrent typing merges. REST writes go
 * through the exact same Y.Doc that WebSocket clients edit, so open browsers see them live.
 */
export const REST_ORIGIN = Symbol('rest');

const SCALARS = ['x', 'y', 'w', 'h', 'color', 'from', 'to'] as const;

function objects(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap('objects') as Y.Map<Y.Map<unknown>>;
}

export function setText(obj: Y.Map<unknown>, text: string) {
  let t = obj.get('text');
  if (!(t instanceof Y.Text)) {
    t = new Y.Text();
    obj.set('text', t);
  }
  const yt = t as Y.Text;
  if (yt.toString() !== text) {
    yt.delete(0, yt.length);
    yt.insert(0, text);
  }
}

export function serialize(id: string, m: Y.Map<unknown>) {
  const t = m.get('text');
  const out: Record<string, unknown> = {
    id,
    type: m.get('type'),
    text: t instanceof Y.Text ? t.toString() : '',
  };
  for (const k of [...SCALARS, 'z', 'ai'] as const) {
    const v = m.get(k);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function listObjects(doc: Y.Doc) {
  const out: Record<string, unknown>[] = [];
  objects(doc).forEach((m, id) => out.push(serialize(id, m)));
  return out;
}

export class BoardFullError extends Error {}

export function createObject(doc: Y.Doc, input: CreateObjectInput): string {
  const map = objects(doc);
  if (map.size >= MAX_OBJECTS_PER_BOARD) throw new BoardFullError('board object limit reached');
  const id = randomUUID();
  doc.transact(() => {
    // Single writer per board, so "max z + 1" cannot race with another REST call.
    let z = 0;
    map.forEach((m) => {
      const mz = m.get('z');
      if (typeof mz === 'number' && mz > z) z = mz;
    });
    const obj = new Y.Map<unknown>();
    map.set(id, obj);
    obj.set('type', input.type);
    obj.set('z', z + 1);
    for (const k of SCALARS) if (input[k] !== undefined) obj.set(k, input[k]);
    setText(obj, input.text);
  }, REST_ORIGIN);
  return id;
}

/** Returns the updated object, or null when the id does not exist. */
export function patchObject(doc: Y.Doc, id: string, patch: PatchObjectInput) {
  const obj = objects(doc).get(id);
  if (!obj) return null;
  doc.transact(() => {
    for (const k of SCALARS) if (patch[k] !== undefined) obj.set(k, patch[k]);
    if (patch.text !== undefined) setText(obj, patch.text);
  }, REST_ORIGIN);
  return serialize(id, obj);
}

export function deleteObject(doc: Y.Doc, id: string): boolean {
  const map = objects(doc);
  if (!map.has(id)) return false;
  doc.transact(() => map.delete(id), REST_ORIGIN);
  return true;
}

/** Origin of AI-applied changes, so they are attributable and distinguishable from user edits. */
export const AI_ORIGIN = Symbol('ai');

export class BatchConflictError extends Error {}

export interface BatchResult {
  applied: boolean;
  ids: Record<string, string>;
}

/**
 * Applies a worker-computed plan in ONE transaction. `jobId` is recorded inside the doc
 * itself, in the same transaction, so a retry after a crash can never apply the plan twice
 * (and the marker is persisted and replicated like any other CRDT data).
 */
export function applyBatch(doc: Y.Doc, body: BatchBody): BatchResult {
  const marks = doc.getMap('aijobs');
  if (marks.has(body.jobId)) return { applied: false, ids: {} };
  const map = objects(doc);
  const creates = body.ops.filter((o) => o.op === 'create').length;
  if (map.size + creates > MAX_OBJECTS_PER_BOARD)
    throw new BatchConflictError('board object limit');

  const ids: Record<string, string> = {};
  doc.transact(() => {
    let z = 0;
    map.forEach((m) => {
      const mz = m.get('z');
      if (typeof mz === 'number' && mz > z) z = mz;
    });
    for (const op of body.ops) if (op.op === 'create') ids[op.key] = randomUUID();
    const resolve = (ref?: string) => (ref?.startsWith('$') ? ids[ref.slice(1)] : ref);

    for (const op of body.ops) {
      if (op.op === 'create') {
        const obj = new Y.Map<unknown>();
        map.set(ids[op.key]!, obj);
        obj.set('type', op.type);
        obj.set('z', ++z);
        obj.set('x', op.x);
        obj.set('y', op.y);
        obj.set('w', op.w ?? 170);
        obj.set('h', op.h ?? 120);
        if (op.color) obj.set('color', op.color);
        if (op.ai) obj.set('ai', op.ai);
        const from = resolve(op.from);
        const to = resolve(op.to);
        if (from) obj.set('from', from);
        if (to) obj.set('to', to);
        setText(obj, op.text ?? '');
      } else if (op.op === 'delete') {
        // Only objects the AI itself created can be removed this way; user objects are never touched.
        if (map.get(op.id)?.get('ai')) map.delete(op.id);
      } else {
        const obj = map.get(op.id);
        if (!obj) continue; // deleted since the worker read the board: skip, do not fail
        for (const k of ['x', 'y', 'w', 'h', 'color'] as const) {
          if (op[k] !== undefined) obj.set(k, op[k]);
        }
      }
    }
    marks.set(body.jobId, true);
  }, AI_ORIGIN);
  return { applied: true, ids };
}

/**
 * Posts AI review findings into the COMMENTS doc; the board content is never touched. A new review
 * replaces the previous one's comments, except those a person replied to.
 */
export function applyAiComments(doc: Y.Doc, body: CommentsBody, now = Date.now()) {
  const marks = doc.getMap('aijobs');
  if (marks.has(body.jobId)) return { applied: false };
  const arr = doc.getArray<{ id: string; ai?: boolean; parentId?: string }>('comments');
  doc.transact(() => {
    const replied = new Set(arr.toArray().map((c) => c.parentId));
    for (let i = arr.length - 1; i >= 0; i--) {
      const c = arr.get(i);
      if (c.ai && !replied.has(c.id)) arr.delete(i);
    }
    arr.push(
      body.comments.map((c) => ({
        id: randomUUID(),
        author: 'AI reviewer',
        ai: true,
        body: c.body,
        ts: now,
        ...(c.objectId ? { objectId: c.objectId } : {}),
      })),
    );
    marks.set(body.jobId, true);
  }, AI_ORIGIN);
  return { applied: true };
}
