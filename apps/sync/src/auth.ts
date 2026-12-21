import type { IncomingMessage } from 'node:http';
import { isRole, type Role } from '@mirro/shared';

export interface Grant {
  role: Role;
}

/** Decides who may open which board. Returns null to reject. */
export type Authenticator = (
  req: IncomingMessage,
  boardId: string,
  url: URL,
) => Promise<Grant | null>;

/**
 * TEMPORARY (Day 1): trusts ?dev_role=. Only active when DEV_AUTH=true and must be removed
 * once single-use ws-tickets issued by the API exist (Day 2). Production default rejects all.
 */
export function devAuthenticator(enabled: boolean): Authenticator {
  return async (_req, _boardId, url) => {
    if (!enabled) return null;
    const role = url.searchParams.get('dev_role');
    return isRole(role) ? { role } : null;
  };
}
