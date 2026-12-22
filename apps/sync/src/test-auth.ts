import { isRole } from '@mirro/shared';
import type { Authenticator } from './auth.js';

/** TEST ONLY: trusts ?dev_role=. Never imported by main.ts. */
export const devAuthenticator: Authenticator = async (_req, _boardId, url) => {
  const role = url.searchParams.get('dev_role');
  return isRole(role) ? { role } : null;
};
