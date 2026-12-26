import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Role } from '@mirro/shared';

export interface User {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
}
export interface Workspace {
  id: string;
  name: string;
}
export interface Board {
  id: string;
  workspace_id: string;
  title: string;
  /** How many people were given explicit access to this board (listBoards only). */
  shared_count?: number;
}

export interface NotificationRow {
  id: string;
  board_id: string;
  board_title: string;
  kind: 'mention' | 'reply';
  from_name: string;
  snippet: string;
  created_at: string;
  read: boolean;
}

export interface LinkRow {
  id: string;
  role: Role;
  created_at: string;
}

/** Everything the api needs from the database. Memory impl for tests, Pg impl for real. */
export interface Repo {
  createEvalBoard(): Promise<string>;
  boardExists(boardId: string): Promise<boolean>;
  createUser(email: string, name: string, passwordHash: string): Promise<User | null>;
  findUserByEmail(email: string): Promise<User | null>;
  createWorkspace(ownerId: string, name: string): Promise<Workspace>;
  listWorkspaces(userId: string): Promise<(Workspace & { role: Role })[]>;
  workspaceRole(userId: string, workspaceId: string): Promise<Role | null>;
  createBoard(workspaceId: string, title: string): Promise<Board>;
  listBoards(workspaceId: string): Promise<Board[]>;
  renameBoard(boardId: string, title: string): Promise<boolean>;
  deleteBoard(boardId: string): Promise<boolean>;
  /** Board-level role if set, else the user's workspace role. */
  boardRole(userId: string, boardId: string): Promise<Role | null>;
  listMembers(boardId: string): Promise<{ user_id: string; email: string; role: Role }[]>;
  /** Boards someone else shared with this user (explicit board membership). */
  listSharedBoards(
    userId: string,
  ): Promise<{ id: string; title: string; role: Role; owner: string }[]>;
  setBoardMember(boardId: string, userId: string, role: Role): Promise<void>;
  removeBoardMember(boardId: string, userId: string): Promise<boolean>;
  audit(actor: string, action: string, boardId?: string, detail?: unknown): Promise<void>;
  /** Everyone with access to the board, for @mentions. Names only, never emails. */
  createLink(boardId: string, role: Role, tokenHash: string, createdBy: string): Promise<LinkRow>;
  /** Links that still work. */
  listLinks(boardId: string): Promise<LinkRow[]>;
  revokeLink(boardId: string, linkId: string): Promise<boolean>;
  findLink(tokenHash: string): Promise<{ id: string; boardId: string; role: Role } | null>;
  linkActive(linkId: string): Promise<boolean>;
  listPeople(boardId: string): Promise<{ id: string; name: string }[]>;
  /** Newest 30, only for boards the user can still open. */
  listNotifications(userId: string): Promise<NotificationRow[]>;
  markNotificationsRead(userId: string): Promise<void>;
  saveRefresh(userId: string, tokenHash: string, expiresAt: Date): Promise<void>;
  /**
   * Rotation: marks the token used and returns its user. If the token was already used
   * (stolen-and-replayed), every refresh token of that user is revoked and reused=true.
   */
  consumeRefresh(tokenHash: string): Promise<{ userId: string; reused: boolean } | null>;
  revokeRefresh(tokenHash: string): Promise<void>;
}

export class MemoryRepo implements Repo {
  users = new Map<string, User>();
  workspaces = new Map<string, Workspace & { members: Map<string, Role> }>();
  boards = new Map<string, Board & { members: Map<string, Role> }>();
  auditLog: { actor: string; action: string; boardId?: string }[] = [];

  async createEvalBoard() {
    const id = randomUUID();
    this.boards.set(id, { id, workspace_id: 'eval', title: 'eval', members: new Map() });
    return id;
  }
  async boardExists(id: string) {
    return this.boards.has(id);
  }
  async createUser(email: string, name: string, passwordHash: string) {
    email = email.toLowerCase();
    if ([...this.users.values()].some((u) => u.email === email)) return null;
    const u = { id: randomUUID(), email, name, passwordHash };
    this.users.set(u.id, u);
    return u;
  }
  async findUserByEmail(email: string) {
    return [...this.users.values()].find((u) => u.email === email.toLowerCase()) ?? null;
  }
  async createWorkspace(ownerId: string, name: string) {
    const w = { id: randomUUID(), name, members: new Map<string, Role>([[ownerId, 'owner']]) };
    this.workspaces.set(w.id, w);
    return { id: w.id, name };
  }
  async listWorkspaces(userId: string) {
    return [...this.workspaces.values()]
      .filter((w) => w.members.has(userId))
      .map((w) => ({ id: w.id, name: w.name, role: w.members.get(userId)! }));
  }
  async workspaceRole(userId: string, wid: string) {
    return this.workspaces.get(wid)?.members.get(userId) ?? null;
  }
  async createBoard(workspace_id: string, title: string) {
    const b = { id: randomUUID(), workspace_id, title, members: new Map<string, Role>() };
    this.boards.set(b.id, b);
    return { id: b.id, workspace_id, title };
  }
  async renameBoard(boardId: string, title: string) {
    const b = this.boards.get(boardId);
    if (!b) return false;
    b.title = title;
    return true;
  }
  async deleteBoard(boardId: string) {
    return this.boards.delete(boardId);
  }
  async listBoards(wid: string) {
    return [...this.boards.values()]
      .filter((b) => b.workspace_id === wid)
      .map(({ id, workspace_id, title, members }) => ({
        id,
        workspace_id,
        title,
        shared_count: members.size,
      }));
  }
  async boardRole(userId: string, boardId: string) {
    const b = this.boards.get(boardId);
    if (!b) return null;
    return (
      b.members.get(userId) ?? this.workspaces.get(b.workspace_id)?.members.get(userId) ?? null
    );
  }
  async listSharedBoards(userId: string) {
    return [...this.boards.values()]
      .filter((b) => b.members.has(userId))
      .map((b) => ({
        id: b.id,
        title: b.title,
        role: b.members.get(userId)!,
        owner:
          this.users.get(
            [...(this.workspaces.get(b.workspace_id)?.members ?? [])].find(
              ([, r]) => r === 'owner',
            )?.[0] ?? '',
          )?.name ?? '',
      }));
  }
  async listMembers(boardId: string) {
    const b = this.boards.get(boardId);
    return [...(b?.members ?? [])].map(([user_id, role]) => ({
      user_id,
      email: this.users.get(user_id)?.email ?? '',
      role,
    }));
  }
  async setBoardMember(boardId: string, userId: string, role: Role) {
    this.boards.get(boardId)?.members.set(userId, role);
  }
  async removeBoardMember(boardId: string, userId: string) {
    return this.boards.get(boardId)?.members.delete(userId) ?? false;
  }
  async audit(actor: string, action: string, boardId?: string) {
    this.auditLog.push({ actor, action, boardId });
  }
  notifications: (NotificationRow & { user_id: string })[] = [];
  links = new Map<string, LinkRow & { boardId: string; hash: string; revoked: boolean }>();
  async createLink(boardId: string, role: Role, hash: string) {
    const l = { id: randomUUID(), role, created_at: new Date().toISOString() };
    this.links.set(l.id, { ...l, boardId, hash, revoked: false });
    return l;
  }
  async listLinks(boardId: string) {
    return [...this.links.values()]
      .filter((l) => l.boardId === boardId && !l.revoked)
      .map((l) => ({ id: l.id, role: l.role, created_at: l.created_at }));
  }
  async revokeLink(boardId: string, linkId: string) {
    const l = this.links.get(linkId);
    if (!l || l.boardId !== boardId || l.revoked) return false;
    l.revoked = true;
    return true;
  }
  async findLink(hash: string) {
    const l = [...this.links.values()].find((x) => x.hash === hash && !x.revoked);
    return l ? { id: l.id, boardId: l.boardId, role: l.role } : null;
  }
  async linkActive(linkId: string) {
    const l = this.links.get(linkId);
    return !!l && !l.revoked && this.boards.has(l.boardId);
  }
  async listPeople(boardId: string) {
    const b = this.boards.get(boardId);
    if (!b) return [];
    const ids = new Set([
      ...b.members.keys(),
      ...(this.workspaces.get(b.workspace_id)?.members.keys() ?? []),
    ]);
    return [...ids].flatMap((id) => {
      const u = this.users.get(id);
      return u ? [{ id, name: u.name }] : [];
    });
  }
  async listNotifications(userId: string) {
    const out: NotificationRow[] = [];
    for (const { user_id, ...n } of this.notifications)
      if (user_id === userId && (await this.boardRole(userId, n.board_id))) out.push(n);
    return out.slice(-30).reverse();
  }
  async markNotificationsRead(userId: string) {
    for (const n of this.notifications) if (n.user_id === userId) n.read = true;
  }
  refresh = new Map<string, { userId: string; expires: number; revoked: boolean }>();
  async saveRefresh(userId: string, tokenHash: string, expiresAt: Date) {
    this.refresh.set(tokenHash, { userId, expires: expiresAt.getTime(), revoked: false });
  }
  async consumeRefresh(tokenHash: string) {
    const t = this.refresh.get(tokenHash);
    if (!t || t.expires < Date.now()) return null;
    if (t.revoked) {
      for (const o of this.refresh.values()) if (o.userId === t.userId) o.revoked = true;
      return { userId: t.userId, reused: true };
    }
    t.revoked = true;
    return { userId: t.userId, reused: false };
  }
  async revokeRefresh(tokenHash: string) {
    const t = this.refresh.get(tokenHash);
    if (t) t.revoked = true;
  }
}

export class PgRepo implements Repo {
  private evalWs?: string;
  constructor(private pool: pg.Pool) {}

  /** Eval boards need a workspace (FK). One system user + one "eval" workspace, created lazily. */
  private async evalWorkspace(): Promise<string> {
    if (this.evalWs) return this.evalWs;
    const u = await this.pool.query(
      `INSERT INTO users (email, password_hash, name) VALUES ('eval@system.invalid','!','eval')
       ON CONFLICT (email) DO UPDATE SET name = users.name RETURNING id`,
    );
    const userId = u.rows[0].id as string;
    const existing = await this.pool.query(
      `SELECT id FROM workspaces WHERE owner_id = $1 AND name = 'eval' LIMIT 1`,
      [userId],
    );
    if (existing.rows[0]) return (this.evalWs = existing.rows[0].id as string);
    const w = await this.pool.query(
      `INSERT INTO workspaces (name, owner_id) VALUES ('eval', $1) RETURNING id`,
      [userId],
    );
    return (this.evalWs = w.rows[0].id as string);
  }

  async createEvalBoard() {
    const ws = await this.evalWorkspace();
    const r = await this.pool.query(
      `INSERT INTO boards (workspace_id, title, is_eval) VALUES ($1,'eval board',true) RETURNING id`,
      [ws],
    );
    return r.rows[0].id as string;
  }
  async boardExists(id: string) {
    const r = await this.pool.query('SELECT 1 FROM boards WHERE id = $1', [id]);
    return r.rowCount === 1;
  }
  async createUser(email: string, name: string, passwordHash: string) {
    const r = await this.pool.query(
      `INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3)
       ON CONFLICT (email) DO NOTHING RETURNING id, email, name, password_hash`,
      [email.toLowerCase(), name, passwordHash],
    );
    return r.rows[0] ? toUser(r.rows[0]) : null;
  }
  async findUserByEmail(email: string) {
    const r = await this.pool.query(
      'SELECT id, email, name, password_hash FROM users WHERE email = $1',
      [email.toLowerCase()],
    );
    return r.rows[0] ? toUser(r.rows[0]) : null;
  }
  async createWorkspace(ownerId: string, name: string) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const w = await c.query(
        'INSERT INTO workspaces (name, owner_id) VALUES ($1,$2) RETURNING id, name',
        [name, ownerId],
      );
      await c.query(
        `INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,$2,'owner')`,
        [w.rows[0].id, ownerId],
      );
      await c.query('COMMIT');
      return w.rows[0] as Workspace;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
  async listWorkspaces(userId: string) {
    const r = await this.pool.query(
      `SELECT w.id, w.name, m.role FROM workspaces w JOIN memberships m ON m.workspace_id = w.id
       WHERE m.user_id = $1 ORDER BY w.created_at`,
      [userId],
    );
    return r.rows;
  }
  async workspaceRole(userId: string, wid: string) {
    const r = await this.pool.query(
      'SELECT role FROM memberships WHERE user_id = $1 AND workspace_id = $2',
      [userId, wid],
    );
    return (r.rows[0]?.role as Role) ?? null;
  }
  async createBoard(workspaceId: string, title: string) {
    const r = await this.pool.query(
      'INSERT INTO boards (workspace_id, title) VALUES ($1,$2) RETURNING id, workspace_id, title',
      [workspaceId, title],
    );
    return r.rows[0] as Board;
  }
  async renameBoard(boardId: string, title: string) {
    const r = await this.pool.query('UPDATE boards SET title = $2 WHERE id = $1 AND NOT is_eval', [
      boardId,
      title,
    ]);
    return (r.rowCount ?? 0) > 0;
  }
  async deleteBoard(boardId: string) {
    // doc_updates, snapshots, comments, members and AI jobs all cascade from the board row
    const r = await this.pool.query('DELETE FROM boards WHERE id = $1 AND NOT is_eval', [boardId]);
    return (r.rowCount ?? 0) > 0;
  }
  async listBoards(wid: string) {
    const r = await this.pool.query(
      `SELECT b.id, b.workspace_id, b.title,
              (SELECT count(*)::int FROM board_members bm WHERE bm.board_id = b.id) AS shared_count
       FROM boards b WHERE b.workspace_id = $1 AND NOT b.is_eval ORDER BY b.created_at`,
      [wid],
    );
    return r.rows;
  }
  async boardRole(userId: string, boardId: string) {
    const r = await this.pool.query(
      `SELECT COALESCE(bm.role, m.role) AS role
       FROM boards b
       LEFT JOIN board_members bm ON bm.board_id = b.id AND bm.user_id = $1
       LEFT JOIN memberships m ON m.workspace_id = b.workspace_id AND m.user_id = $1
       WHERE b.id = $2`,
      [userId, boardId],
    );
    return (r.rows[0]?.role as Role) ?? null;
  }
  async listSharedBoards(userId: string) {
    const r = await this.pool.query(
      `SELECT b.id, b.title, bm.role, u.name AS owner FROM board_members bm
       JOIN boards b ON b.id = bm.board_id
       JOIN workspaces w ON w.id = b.workspace_id JOIN users u ON u.id = w.owner_id
       WHERE bm.user_id = $1 AND NOT b.is_eval ORDER BY b.created_at DESC`,
      [userId],
    );
    return r.rows;
  }
  async listMembers(boardId: string) {
    const r = await this.pool.query(
      `SELECT bm.user_id, u.email, bm.role FROM board_members bm JOIN users u ON u.id = bm.user_id
       WHERE bm.board_id = $1`,
      [boardId],
    );
    return r.rows;
  }
  async setBoardMember(boardId: string, userId: string, role: Role) {
    await this.pool.query(
      `INSERT INTO board_members (board_id, user_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (board_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [boardId, userId, role],
    );
  }
  async removeBoardMember(boardId: string, userId: string) {
    const r = await this.pool.query(
      'DELETE FROM board_members WHERE board_id = $1 AND user_id = $2',
      [boardId, userId],
    );
    return (r.rowCount ?? 0) > 0;
  }
  async createLink(boardId: string, role: Role, hash: string, createdBy: string) {
    const r = await this.pool.query(
      `INSERT INTO share_links (board_id, role, token_hash, created_by) VALUES ($1,$2,$3,$4)
       RETURNING id, role, created_at`,
      [boardId, role, hash, createdBy],
    );
    return r.rows[0] as LinkRow;
  }
  async listLinks(boardId: string) {
    const r = await this.pool.query(
      `SELECT id, role, created_at FROM share_links
       WHERE board_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`,
      [boardId],
    );
    return r.rows as LinkRow[];
  }
  async revokeLink(boardId: string, linkId: string) {
    const r = await this.pool.query(
      `UPDATE share_links SET revoked_at = now()
       WHERE id = $1 AND board_id = $2 AND revoked_at IS NULL`,
      [linkId, boardId],
    );
    return (r.rowCount ?? 0) > 0;
  }
  async findLink(hash: string) {
    const r = await this.pool.query(
      `SELECT id, board_id AS "boardId", role FROM share_links
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [hash],
    );
    return (r.rows[0] as { id: string; boardId: string; role: Role }) ?? null;
  }
  async linkActive(linkId: string) {
    const r = await this.pool.query(
      'SELECT 1 FROM share_links WHERE id = $1 AND revoked_at IS NULL',
      [linkId],
    );
    return r.rowCount === 1;
  }
  async listPeople(boardId: string) {
    const r = await this.pool.query(
      `SELECT u.id, u.name FROM users u, boards b WHERE b.id = $1 AND (
         EXISTS (SELECT 1 FROM board_members bm WHERE bm.board_id = b.id AND bm.user_id = u.id) OR
         EXISTS (SELECT 1 FROM memberships m WHERE m.workspace_id = b.workspace_id AND m.user_id = u.id))
       ORDER BY u.name LIMIT 100`,
      [boardId],
    );
    return r.rows;
  }
  async listNotifications(userId: string) {
    const r = await this.pool.query(
      `SELECT n.id, n.board_id, b.title AS board_title, n.kind, n.from_name, n.snippet, n.created_at,
              n.read_at IS NOT NULL AS read
       FROM notifications n JOIN boards b ON b.id = n.board_id
       WHERE n.user_id = $1 AND (
         EXISTS (SELECT 1 FROM board_members bm WHERE bm.board_id = b.id AND bm.user_id = $1) OR
         EXISTS (SELECT 1 FROM memberships m WHERE m.workspace_id = b.workspace_id AND m.user_id = $1))
       ORDER BY n.created_at DESC LIMIT 30`,
      [userId],
    );
    return r.rows;
  }
  async markNotificationsRead(userId: string) {
    await this.pool.query(
      'UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL',
      [userId],
    );
  }
  async saveRefresh(userId: string, tokenHash: string, expiresAt: Date) {
    await this.pool.query(
      'INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1,$2,$3)',
      [userId, tokenHash, expiresAt],
    );
  }
  async consumeRefresh(tokenHash: string) {
    // One atomic UPDATE: only an unused, unexpired token can be consumed.
    const ok = await this.pool.query(
      `UPDATE refresh_tokens SET revoked_at = now()
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now() RETURNING user_id`,
      [tokenHash],
    );
    if (ok.rows[0]) return { userId: ok.rows[0].user_id as string, reused: false };
    // Not consumable: if it exists, unexpired and already revoked, someone replayed it.
    const old = await this.pool.query(
      'SELECT user_id FROM refresh_tokens WHERE token_hash = $1 AND expires_at > now()',
      [tokenHash],
    );
    if (!old.rows[0]) return null;
    const userId = old.rows[0].user_id as string;
    await this.pool.query(
      'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
      [userId],
    );
    return { userId, reused: true };
  }
  async revokeRefresh(tokenHash: string) {
    await this.pool.query(
      'UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
      [tokenHash],
    );
  }
  async audit(actor: string, action: string, boardId?: string, detail?: unknown) {
    await this.pool.query(
      'INSERT INTO audit_log (actor, action, board_id, detail) VALUES ($1,$2,$3,$4)',
      [actor, action, boardId ?? null, detail ? JSON.stringify(detail) : null],
    );
  }
}

function toUser(r: { id: string; email: string; name: string; password_hash: string }): User {
  return { id: r.id, email: r.email, name: r.name, passwordHash: r.password_hash };
}
