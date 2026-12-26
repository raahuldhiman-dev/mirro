import * as Y from 'yjs';
import { setText } from './objects.js';

export const RESTORE_ORIGIN = Symbol('restore');

/**
 * Restore = edit the LIVE document until its objects match the saved version. It never replaces the
 * document, so it is an ordinary CRDT change: everyone receives it, offline editors merge with it,
 * and it can be undone. `mark` goes into `aijobs`, which is how browsers recognise a server-made
 * change their user may undo.
 */
export function restoreObjects(live: Y.Doc, state: Uint8Array, mark: string): void {
  const saved = new Y.Doc();
  Y.applyUpdate(saved, state);
  const from = saved.getMap<Y.Map<unknown>>('objects');
  const to = live.getMap<Y.Map<unknown>>('objects');
  live.transact(() => {
    for (const id of [...to.keys()]) if (!from.has(id)) to.delete(id);
    from.forEach((src, id) => {
      let dst = to.get(id);
      if (!dst) {
        dst = new Y.Map<unknown>();
        to.set(id, dst);
      }
      for (const k of [...dst.keys()]) if (!src.has(k)) dst.delete(k);
      src.forEach((v, k) => {
        if (v instanceof Y.Text) setText(dst, v.toString());
        else if (dst.get(k) !== v) dst.set(k, v);
      });
    });
    live.getMap('aijobs').set(mark, true);
  }, RESTORE_ORIGIN);
  saved.destroy();
}
