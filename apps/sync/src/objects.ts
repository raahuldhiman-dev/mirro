import * as Y from 'yjs';
import { randomUUID } from 'node:crypto';
import {
  MAX_OBJECTS_PER_BOARD,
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

function setText(obj: Y.Map<unknown>, text: string) {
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
  for (const k of [...SCALARS, 'z'] as const) {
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
