import type { IncomingMessage } from 'node:http';
import { isRole, verifyJwt, type Role } from '@mirro/shared';

export interface Grant {
  role: Role;
  /** Verified id of the connected person (user id, or an eval actor). */
  actor?: string;
}

/** Decides who may open which board. Returns null to reject. */
export type Authenticator = (
  req: IncomingMessage,
  boardId: string,
  url: URL,
) => Promise<Grant | null>;

/**
 * WebSocket auth by single-use ticket. The api issues a 60 s signed ticket
 * (POST /api/boards/:id/ws-ticket) carrying board id + role; we verify the signature,
 * check it is for THIS board, and burn its jti so a leaked URL cannot be replayed.
 * The role comes only from the signed ticket, never from anything the client sends.
 */
export function ticketAuthenticator(secret: string): Authenticator {
  const used = new Map<string, number>(); // jti -> expiry (ms)
  return async (_req, boardId, url) => {
    const now = Date.now();
    for (const [jti, exp] of used) if (exp < now) used.delete(jti);

    const ticket = url.searchParams.get('ticket');
    if (!ticket) return null;
    const c = verifyJwt(ticket, secret, 'ws');
    if (!c || c.bid !== boardId || !c.jti || !isRole(c.role)) return null;
    if (used.has(c.jti)) return null;
    used.set(c.jti, c.exp * 1000);
    return { role: c.role, actor: c.sub };
  };
}
