import type pg from 'pg';
import * as Y from 'yjs';

export interface Notification {
  userId: string;
  boardId: string;
  commentId: string;
  kind: 'mention' | 'reply';
  /** The verified id of whoever wrote it (from their ticket), never a name from the document. */
  actor: string;
  snippet: string;
}

export interface Notifier {
  add(n: Notification): Promise<void>;
}

interface Comment {
  id?: string;
  body?: string;
  parentId?: string;
  authorId?: string;
  mentions?: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PER_COMMENT = 10;

/** Who should hear about one new comment: the people it mentions, and whoever it replies to. */
export function recipients(c: Comment, all: Comment[], actor: string) {
  const out = new Map<string, 'mention' | 'reply'>();
  if (c.parentId) {
    const parent = all.find((p) => p.id === c.parentId);
    if (parent?.authorId) out.set(parent.authorId, 'reply');
  }
  if (Array.isArray(c.mentions))
    for (const m of c.mentions.slice(0, MAX_PER_COMMENT))
      if (typeof m === 'string') out.set(m, 'mention');
  out.delete(actor);
  return [...out].filter(([id]) => UUID.test(id));
}

/**
 * Watches a comments document and records notifications for comments that a connected person just
 * added. Comments written offline arrive the same way on reconnect. `actorOf` returns nothing for
 * anything that is not a live connection (loading from disk, the AI reviewer).
 */
export function watchComments(
  boardId: string,
  doc: Y.Doc,
  actorOf: (origin: unknown) => string | undefined,
  notifier: Notifier,
  log: (msg: string, err?: unknown) => void,
) {
  const arr = doc.getArray<Comment>('comments');
  arr.observe((event, tx) => {
    const actor = actorOf(tx.origin);
    if (!actor) return;
    const added = event.changes.delta.flatMap((d) => (d.insert as Comment[] | undefined) ?? []);
    if (!added.length) return;
    const all = arr.toArray();
    for (const c of added.slice(0, 50)) {
      if (typeof c?.id !== 'string') continue;
      for (const [userId, kind] of recipients(c, all, actor)) {
        void notifier
          .add({
            userId,
            boardId,
            commentId: c.id.slice(0, 64),
            kind,
            actor,
            snippet: String(c.body ?? '').slice(0, 140),
          })
          .catch((e) => log('notify failed', e));
      }
    }
  });
}

export class PgNotifier implements Notifier {
  constructor(private pool: pg.Pool) {}
  async add(n: Notification) {
    // only people who can open the board are notified, whatever the comment claims
    await this.pool.query(
      `INSERT INTO notifications (user_id, board_id, comment_id, kind, from_name, snippet)
       SELECT u.id, b.id, $3, $4, COALESCE((SELECT name FROM users WHERE id = $5), 'A guest'), $6
       FROM boards b JOIN users u ON u.id = $1
       WHERE b.id = $2 AND (
         EXISTS (SELECT 1 FROM board_members bm WHERE bm.board_id = b.id AND bm.user_id = u.id) OR
         EXISTS (SELECT 1 FROM memberships m WHERE m.workspace_id = b.workspace_id AND m.user_id = u.id))
       ON CONFLICT (user_id, comment_id) DO NOTHING`,
      [n.userId, n.boardId, n.commentId, n.kind, UUID.test(n.actor) ? n.actor : null, n.snippet],
    );
  }
}
