/** Board roles, highest privilege first. Single source of truth for permissions (REST + WS). */
export const ROLES = ['owner', 'editor', 'commenter', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

/** The two Yjs docs per board. `comments` exists so commenters can write without touching objects. */
export const DOC_NAMES = ['content', 'comments'] as const;
export type DocName = (typeof DOC_NAMES)[number];

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}

export function isDocName(v: unknown): v is DocName {
  return typeof v === 'string' && (DOC_NAMES as readonly string[]).includes(v);
}

export function canWriteDoc(role: Role, doc: DocName): boolean {
  if (doc === 'content') return role === 'owner' || role === 'editor';
  return role !== 'viewer'; // comments: owner, editor, commenter
}

export function canRunAi(role: Role): boolean {
  return role === 'owner' || role === 'editor';
}

export function canManageMembers(role: Role): boolean {
  return role === 'owner';
}
