import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { z } from 'zod';
import {
  ROLES,
  canManageMembers,
  canRunAi,
  canWriteDoc,
  diagramParams,
  selectionParams,
  isAiKind,
  type AiJob,
  type AiJobStore,
  createObjectSchema,
  patchObjectSchema,
  signJwt,
  verifyJwt,
  type Role,
} from '@mirro/shared';
import type { Repo } from './repo.js';
import { hashPassword, verifyPassword } from './password.js';
import { RateLimiter } from './ratelimit.js';

export interface AppOptions {
  repo: Repo;
  /** AI job queue (api enqueues and reads status; the worker claims and completes). */
  jobs: AiJobStore;
  jwtSecret: string;
  internalSecret: string;
  syncUrl: string;
  allowedOrigins: string[];
  evalEnabled: boolean;
  /** Set the Secure flag + SameSite=None (production, cross-site web origin). */
  secureCookies?: boolean;
  /** Test hook: override fetch used to reach the sync service. */
  fetchImpl?: typeof fetch;
}

const gzipAsync = promisify(gzip);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCESS_TTL = 15 * 60; // short; the httpOnly refresh cookie renews it
const REFRESH_TTL = 30 * 24 * 60 * 60;
const COOKIE = 'mirro_rt';
const EVAL_TTL = 24 * 60 * 60;
const WS_TICKET_TTL = 60;
const AI_JOBS_PER_BOARD_PER_DAY = 100;

const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(10).max(200),
  name: z.string().min(1).max(100),
});
const loginSchema = z.object({ email: z.string().max(254), password: z.string().max(200) });
const titleSchema = z.object({ name: z.string().min(1).max(100) });
const boardSchema = z.object({ title: z.string().min(1).max(200) });
const versionSchema = z.object({ label: z.string().max(80).optional() });
const linkSchema = z.object({ role: z.enum(['editor', 'commenter', 'viewer']) });
const joinSchema = z.object({ token: z.string().min(16).max(100) });
const memberSchema = z.object({ email: z.string().email(), role: z.enum(ROLES) });

export function buildApp(opts: AppOptions) {
  const { repo } = opts;
  const doFetch = opts.fetchImpl ?? fetch;
  const app = Fastify({ bodyLimit: 100_000, trustProxy: true, logger: false });

  const loginLimiter = new RateLimiter(10, 60_000);
  const registerLimiter = new RateLimiter(10, 60_000);
  const evalLimiter = new RateLimiter(120, 60_000); // generous: graders create many sessions
  const aiLimiter = new RateLimiter(5, 60_000); // per actor
  const joinLimiter = new RateLimiter(60, 60_000);
  const versionLimiter = new RateLimiter(20, 60_000); // per actor
  let dummyHash: Promise<string> | undefined;

  // --- CORS + security headers (strict allow-list; no wildcard) ---
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    if (opts.secureCookies) reply.header('strict-transport-security', 'max-age=31536000');
    const origin = req.headers.origin;
    if (origin && opts.allowedOrigins.includes(origin)) {
      reply.header('access-control-allow-origin', origin);
      reply.header('access-control-allow-credentials', 'true');
      reply.header('vary', 'origin');
    }
    if (req.method === 'OPTIONS') {
      reply.header('access-control-allow-methods', 'GET,POST,PATCH,DELETE,OPTIONS');
      reply.header('access-control-allow-headers', 'authorization,content-type');
      reply.header('access-control-max-age', '600');
      return reply.code(204).send();
    }
  });

  // Never leak stack traces; validation / parse errors become 400 JSON.
  app.setErrorHandler((err: { statusCode?: number }, _req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) console.error('api error', err);
    reply.code(status).send({ error: status === 500 ? 'internal error' : 'bad request' });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not found' }));

  // --- helpers ---
  const bearer = (req: FastifyRequest) => {
    const h = req.headers.authorization;
    return h?.startsWith('Bearer ') ? h.slice(7).trim() : null;
  };

  /** Authenticated user id from an access token, or replies 401. */
  function requireUser(req: FastifyRequest, reply: FastifyReply): string | null {
    const t = bearer(req);
    const c = t ? verifyJwt(t, opts.jwtSecret, 'access') : null;
    if (!c) {
      reply.code(401).send({ error: 'unauthorized' });
      return null;
    }
    return c.sub;
  }

  /**
   * Resolves the caller's role on a board from EITHER a board-scoped token (eval users) or a
   * user access token (workspace/board membership). The path's board id is always checked
   * against the token / membership, so a token for board A is useless on board B (no BOLA).
   */
  async function boardRole(
    req: FastifyRequest,
    reply: FastifyReply,
    boardId: string,
  ): Promise<{ role: Role; actor: string } | null> {
    const t = bearer(req);
    const c = t ? verifyJwt(t, opts.jwtSecret) : null;
    if (!c || (c.typ !== 'board' && c.typ !== 'access')) {
      reply.code(401).send({ error: 'unauthorized' });
      return null;
    }
    if (!UUID.test(boardId)) {
      reply.code(404).send({ error: 'board not found' });
      return null;
    }
    let role: Role | null = null;
    if (c.typ === 'board') {
      const revoked = c.lid ? !(await repo.linkActive(c.lid)) : false;
      if (!revoked && c.bid === boardId && (ROLES as readonly string[]).includes(c.role ?? '')) {
        role = (await repo.boardExists(boardId)) ? (c.role as Role) : null;
      }
    } else {
      role = await repo.boardRole(c.sub, boardId);
    }
    if (!role) {
      reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    return { role, actor: c.sub };
  }

  async function sync(method: string, path: string, body?: unknown) {
    const res = await doFetch(opts.syncUrl + path, {
      method,
      headers: { 'x-internal-secret': opts.internalSecret, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  }

  const issueAccess = (userId: string) =>
    signJwt({ typ: 'access', sub: userId }, opts.jwtSecret, ACCESS_TTL);

  // Refresh tokens: random, only their SHA-256 is stored, rotated on every use.
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const cookieAttrs = (maxAge: number) =>
    `Path=/api/auth; HttpOnly; Max-Age=${maxAge}; ` +
    (opts.secureCookies ? 'Secure; SameSite=None' : 'SameSite=Lax');
  async function startSession(userId: string, reply: FastifyReply) {
    const raw = randomBytes(32).toString('base64url');
    await repo.saveRefresh(userId, sha(raw), new Date(Date.now() + REFRESH_TTL * 1000));
    reply.header('set-cookie', `${COOKIE}=${raw}; ${cookieAttrs(REFRESH_TTL)}`);
  }
  const readRefresh = (req: FastifyRequest) =>
    /(?:^|;\s*)mirro_rt=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1] ?? null;
  /** Cookie-authenticated endpoints must come from our own web origin (CSRF guard). */
  const originOk = (req: FastifyRequest) =>
    !req.headers.origin || opts.allowedOrigins.includes(req.headers.origin);

  // --- health ---
  app.get('/healthz', async () => ({ ok: true, service: 'api' }));

  // --- test hooks (T1) ---
  app.post('/api/eval/session', async (req, reply) => {
    if (!opts.evalEnabled) return reply.code(404).send({ error: 'not found' });
    if (!evalLimiter.allow(req.ip)) return reply.code(429).send({ error: 'rate limited' });
    const boardId = await repo.createEvalBoard();
    const tok = (role: Role) =>
      signJwt(
        { typ: 'board', sub: `eval:${role}:${boardId}`, bid: boardId, role },
        opts.jwtSecret,
        EVAL_TTL,
      );
    await repo.audit('eval', 'eval.session', boardId);
    return reply.code(200).send({
      board_id: boardId,
      owner_token: tok('owner'),
      editor_token: tok('editor'),
      commenter_token: tok('commenter'),
      viewer_token: tok('viewer'),
    });
  });

  // --- auth ---
  app.post('/api/auth/register', async (req, reply) => {
    if (!registerLimiter.allow(req.ip)) return reply.code(429).send({ error: 'rate limited' });
    const p = registerSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues });
    const user = await repo.createUser(
      p.data.email,
      p.data.name,
      await hashPassword(p.data.password),
    );
    if (!user) return reply.code(409).send({ error: 'email already registered' });
    await repo.audit(user.id, 'auth.register');
    await startSession(user.id, reply);
    return reply.code(201).send({
      access_token: issueAccess(user.id),
      user: { id: user.id, email: user.email, name: user.name },
    });
  });

  app.post('/api/auth/login', async (req, reply) => {
    const p = loginSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'validation' });
    if (!loginLimiter.allow(`${req.ip}:${p.data.email.toLowerCase()}`)) {
      return reply.code(429).send({ error: 'rate limited' });
    }
    const user = await repo.findUserByEmail(p.data.email);
    // Same work and same message whether or not the email exists.
    dummyHash ??= hashPassword('not-a-real-password');
    const ok = await verifyPassword(p.data.password, user?.passwordHash ?? (await dummyHash));
    if (!user || !ok) return reply.code(401).send({ error: 'invalid credentials' });
    await repo.audit(user.id, 'auth.login');
    await startSession(user.id, reply);
    return {
      access_token: issueAccess(user.id),
      user: { id: user.id, email: user.email, name: user.name },
    };
  });

  app.post('/api/auth/refresh', async (req, reply) => {
    if (!originOk(req)) return reply.code(403).send({ error: 'forbidden origin' });
    const raw = readRefresh(req);
    const used = raw ? await repo.consumeRefresh(sha(raw)) : null;
    if (!used || used.reused) {
      if (used?.reused) await repo.audit(used.userId, 'auth.refresh_reuse');
      reply.header('set-cookie', `${COOKIE}=; ${cookieAttrs(0)}`);
      return reply.code(401).send({ error: 'unauthorized' });
    }
    await startSession(used.userId, reply); // rotate
    return { access_token: issueAccess(used.userId) };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (!originOk(req)) return reply.code(403).send({ error: 'forbidden origin' });
    const raw = readRefresh(req);
    if (raw) await repo.revokeRefresh(sha(raw));
    reply.header('set-cookie', `${COOKIE}=; ${cookieAttrs(0)}`);
    return { ok: true };
  });

  // --- workspaces & boards ---
  app.get('/api/workspaces', async (req, reply) => {
    const uid = requireUser(req, reply);
    if (!uid) return;
    return { workspaces: await repo.listWorkspaces(uid) };
  });
  app.post('/api/workspaces', async (req, reply) => {
    const uid = requireUser(req, reply);
    if (!uid) return;
    const p = titleSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues });
    return reply.code(201).send(await repo.createWorkspace(uid, p.data.name));
  });
  app.get<{ Params: { id: string } }>('/api/workspaces/:id/boards', async (req, reply) => {
    const uid = requireUser(req, reply);
    if (!uid) return;
    if (!UUID.test(req.params.id) || !(await repo.workspaceRole(uid, req.params.id))) {
      return reply.code(403).send({ error: 'forbidden' });
    }
    return { boards: await repo.listBoards(req.params.id) };
  });
  app.post<{ Params: { id: string } }>('/api/workspaces/:id/boards', async (req, reply) => {
    const uid = requireUser(req, reply);
    if (!uid) return;
    const role = UUID.test(req.params.id) ? await repo.workspaceRole(uid, req.params.id) : null;
    if (role !== 'owner' && role !== 'editor') return reply.code(403).send({ error: 'forbidden' });
    const p = boardSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues });
    return reply.code(201).send(await repo.createBoard(req.params.id, p.data.title));
  });

  // --- rename / delete a board (owner only, signed-in users; eval tokens cannot) ---
  const ownBoard = async (req: FastifyRequest, reply: FastifyReply, id: string) => {
    const uid = requireUser(req, reply);
    if (!uid) return null;
    if (!UUID.test(id)) {
      reply.code(404).send({ error: 'board not found' });
      return null;
    }
    const role = await repo.boardRole(uid, id);
    if (role !== 'owner') {
      reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    return uid;
  };
  app.patch<{ Params: { id: string } }>('/api/boards/:id', async (req, reply) => {
    const uid = await ownBoard(req, reply, req.params.id);
    if (!uid) return;
    const p = boardSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues });
    if (!(await repo.renameBoard(req.params.id, p.data.title)))
      return reply.code(404).send({ error: 'board not found' });
    await repo.audit(uid, 'board.rename', req.params.id, {});
    return { id: req.params.id, title: p.data.title };
  });
  app.delete<{ Params: { id: string } }>('/api/boards/:id', async (req, reply) => {
    const uid = await ownBoard(req, reply, req.params.id);
    if (!uid) return;
    // disconnect live editors first, then delete (the data cascades)
    try {
      await sync('DELETE', `/internal/boards/${req.params.id}`);
    } catch {
      /* sync unreachable: the rows still go, clients are refused on reconnect */
    }
    if (!(await repo.deleteBoard(req.params.id)))
      return reply.code(404).send({ error: 'board not found' });
    await repo.audit(uid, 'board.delete', req.params.id, {});
    return reply.code(204).send();
  });

  // --- board members (owner only) ---
  app.get('/api/boards/shared', async (req, reply) => {
    const uid = requireUser(req, reply);
    if (!uid) return;
    return { boards: await repo.listSharedBoards(uid) };
  });
  app.get<{ Params: { id: string } }>('/api/boards/:id/members', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    if (!canManageMembers(r.role)) return reply.code(403).send({ error: 'forbidden' });
    return { members: await repo.listMembers(req.params.id) };
  });
  app.post<{ Params: { id: string } }>('/api/boards/:id/members', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    if (!canManageMembers(r.role)) return reply.code(403).send({ error: 'forbidden' });
    const p = memberSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues });
    const user = await repo.findUserByEmail(p.data.email);
    if (!user) return reply.code(404).send({ error: 'user not found' });
    if (user.id === r.actor)
      return reply.code(409).send({ error: 'cannot change your own access' });
    await repo.setBoardMember(req.params.id, user.id, p.data.role);
    await repo.audit(r.actor, 'member.set', req.params.id, { user: user.id, role: p.data.role });
    await reconnectAll(req.params.id); // a lowered role applies to open tabs too
    return reply.code(200).send({ user_id: user.id, role: p.data.role });
  });
  app.delete<{ Params: { id: string }; Querystring: { user_id?: string } }>(
    '/api/boards/:id/members',
    async (req, reply) => {
      const r = await boardRole(req, reply, req.params.id);
      if (!r) return;
      if (!canManageMembers(r.role)) return reply.code(403).send({ error: 'forbidden' });
      const uid = req.query.user_id ?? '';
      if (!UUID.test(uid)) return reply.code(400).send({ error: 'user_id required' });
      if (uid === r.actor) return reply.code(409).send({ error: 'cannot change your own access' });
      const removed = await repo.removeBoardMember(req.params.id, uid);
      if (removed) {
        await repo.audit(r.actor, 'member.remove', req.params.id, { user: uid });
        await reconnectAll(req.params.id);
      }
      return removed ? { ok: true } : reply.code(404).send({ error: 'not a board member' });
    },
  );

  // --- WebSocket ticket: 60 s, single use, role fixed here ---
  app.post<{ Params: { id: string } }>('/api/boards/:id/ws-ticket', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    const ticket = signJwt(
      { typ: 'ws', sub: r.actor, bid: req.params.id, role: r.role, jti: randomUUID() },
      opts.jwtSecret,
      WS_TICKET_TTL,
    );
    return { ticket, role: r.role, expires_in: WS_TICKET_TTL };
  });

  // --- objects (T2-T4): thin client of the sync service; the CRDT is the source of truth ---
  const objPath = (board: string, oid?: string) =>
    `/internal/boards/${board}/objects${oid ? `/${encodeURIComponent(oid)}` : ''}`;

  app.get<{ Params: { id: string } }>('/api/boards/:id/objects', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    const s = await sync('GET', objPath(req.params.id));
    return reply.code(s.status).send(s.body);
  });

  // The whole board as one Yjs update, gzipped: a browser downloads it while its WebSocket is
  // still connecting, so the socket only has to carry what changed in between.
  app.get<{ Params: { id: string } }>('/api/boards/:id/state', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    const res = await doFetch(`${opts.syncUrl}/internal/boards/${req.params.id}/state`, {
      headers: { 'x-internal-secret': opts.internalSecret },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return reply.code(502).send({ error: 'board state unavailable' });
    let body: Buffer = Buffer.from(await res.arrayBuffer());
    if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
      body = await gzipAsync(body);
      reply.header('content-encoding', 'gzip');
    }
    return reply.type('application/octet-stream').send(body);
  });

  app.post<{ Params: { id: string } }>('/api/boards/:id/objects', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    if (!canWriteDoc(r.role, 'content')) return reply.code(403).send({ error: 'forbidden' });
    const p = createObjectSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues });
    const s = await sync('POST', objPath(req.params.id), p.data);
    return reply.code(s.status).send(s.body);
  });

  app.patch<{ Params: { id: string; oid: string } }>(
    '/api/boards/:id/objects/:oid',
    async (req, reply) => {
      const r = await boardRole(req, reply, req.params.id);
      if (!r) return;
      if (!canWriteDoc(r.role, 'content')) return reply.code(403).send({ error: 'forbidden' });
      const p = patchObjectSchema.safeParse(req.body);
      if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues });
      const s = await sync('PATCH', objPath(req.params.id, req.params.oid), p.data);
      return reply.code(s.status).send(s.body);
    },
  );

  app.delete<{ Params: { id: string; oid: string } }>(
    '/api/boards/:id/objects/:oid',
    async (req, reply) => {
      const r = await boardRole(req, reply, req.params.id);
      if (!r) return;
      if (!canWriteDoc(r.role, 'content')) return reply.code(403).send({ error: 'forbidden' });
      const s = await sync('DELETE', objPath(req.params.id, req.params.oid));
      return reply.code(s.status).send(s.body);
    },
  );

  // --- share links: the owner makes and revokes them; anyone holding one may join ---
  /** Make everyone reconnect, so a removed person or revoked link stops receiving at once. */
  async function reconnectAll(boardId: string) {
    try {
      await sync('DELETE', `/internal/boards/${boardId}/connections`);
    } catch {
      /* sync unreachable: they are refused on their next reconnect anyway */
    }
  }

  app.get<{ Params: { id: string } }>('/api/boards/:id/links', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    if (!canManageMembers(r.role)) return reply.code(403).send({ error: 'forbidden' });
    return { links: await repo.listLinks(req.params.id) };
  });
  app.post<{ Params: { id: string } }>('/api/boards/:id/links', async (req, reply) => {
    const uid = await ownBoard(req, reply, req.params.id);
    if (!uid) return;
    const p = linkSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues });
    const token = randomBytes(24).toString('base64url');
    const link = await repo.createLink(req.params.id, p.data.role, sha(token), uid);
    await repo.audit(uid, 'link.create', req.params.id, { link: link.id, role: link.role });
    return reply.code(201).send({ ...link, token }); // the only time the token is shown
  });
  app.delete<{ Params: { id: string; lid: string } }>(
    '/api/boards/:id/links/:lid',
    async (req, reply) => {
      const uid = await ownBoard(req, reply, req.params.id);
      if (!uid) return;
      if (!UUID.test(req.params.lid) || !(await repo.revokeLink(req.params.id, req.params.lid)))
        return reply.code(404).send({ error: 'link not found' });
      await repo.audit(uid, 'link.revoke', req.params.id, { link: req.params.lid });
      await reconnectAll(req.params.id);
      return { ok: true };
    },
  );
  app.post('/api/links/join', async (req, reply) => {
    if (!joinLimiter.allow(req.ip)) return reply.code(429).send({ error: 'rate limited' });
    const p = joinSchema.safeParse(req.body);
    const link = p.success ? await repo.findLink(sha(p.data.token)) : null;
    if (!link) return reply.code(404).send({ error: 'this link is not valid any more' });
    const c = verifyJwt(bearer(req) ?? '', opts.jwtSecret, 'access');
    if (c) {
      // signed in: becomes a member; a link never lowers what someone already has
      const have = await repo.boardRole(c.sub, link.boardId);
      const better = !have || ROLES.indexOf(link.role) < ROLES.indexOf(have);
      if (better) await repo.setBoardMember(link.boardId, c.sub, link.role);
      await repo.audit(c.sub, 'link.join', link.boardId, { link: link.id });
      return { board_id: link.boardId, role: better ? link.role : have };
    }
    const token = signJwt(
      {
        typ: 'board',
        sub: `guest:${randomUUID()}`,
        bid: link.boardId,
        role: link.role,
        lid: link.id,
      },
      opts.jwtSecret,
      EVAL_TTL,
    );
    await repo.audit('guest', 'link.join', link.boardId, { link: link.id });
    return { board_id: link.boardId, role: link.role, token };
  });

  // --- @mentions and notifications ---
  app.get<{ Params: { id: string } }>('/api/boards/:id/people', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    // guests holding a board token have no account, so they are not told who the members are
    const isUser = verifyJwt(bearer(req) ?? '', opts.jwtSecret)?.typ === 'access';
    return {
      me: isUser ? r.actor : null,
      people: isUser ? await repo.listPeople(req.params.id) : [],
    };
  });
  app.get('/api/notifications', async (req, reply) => {
    const uid = requireUser(req, reply);
    if (!uid) return;
    const notifications = await repo.listNotifications(uid);
    return { notifications, unread: notifications.filter((n) => !n.read).length };
  });
  app.post('/api/notifications/read', async (req, reply) => {
    const uid = requireUser(req, reply);
    if (!uid) return;
    await repo.markNotificationsRead(uid);
    return { ok: true };
  });

  // --- version history: anyone on the board may look; only editors save or restore ---
  const verPath = (board: string, vid?: string) =>
    `/internal/boards/${board}/versions${vid ? `/${vid}` : ''}`;

  app.get<{ Params: { id: string } }>('/api/boards/:id/versions', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    const s = await sync('GET', verPath(req.params.id));
    return reply.code(s.status).send(s.body);
  });

  app.post<{ Params: { id: string } }>('/api/boards/:id/versions', async (req, reply) => {
    const r = await boardRole(req, reply, req.params.id);
    if (!r) return;
    if (!canWriteDoc(r.role, 'content')) return reply.code(403).send({ error: 'forbidden' });
    const p = versionSchema.safeParse(req.body ?? {});
    if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues });
    if (!versionLimiter.allow(r.actor)) return reply.code(429).send({ error: 'rate limited' });
    const s = await sync('POST', verPath(req.params.id), p.data);
    return reply.code(s.status).send(s.body);
  });

  app.post<{ Params: { id: string; vid: string } }>(
    '/api/boards/:id/versions/:vid/restore',
    async (req, reply) => {
      const r = await boardRole(req, reply, req.params.id);
      if (!r) return;
      if (!canWriteDoc(r.role, 'content')) return reply.code(403).send({ error: 'forbidden' });
      if (!UUID.test(req.params.vid)) return reply.code(404).send({ error: 'version not found' });
      if (!versionLimiter.allow(r.actor)) return reply.code(429).send({ error: 'rate limited' });
      const s = await sync('POST', verPath(req.params.id, req.params.vid));
      if (s.status === 200)
        await repo.audit(r.actor, 'version.restore', req.params.id, { version: req.params.vid });
      return reply.code(s.status).send(s.body);
    },
  );

  // --- AI facilitator: enqueue only; the worker does the slow part ---
  const aiView = (j: AiJob) => ({
    id: j.id,
    board_id: j.boardId,
    kind: j.kind,
    status: j.status,
    attempts: j.attempts,
    result: j.result,
    error: j.error,
  });

  app.post<{ Params: { id: string; kind: string } }>(
    '/api/boards/:id/ai/:kind',
    async (req, reply) => {
      const r = await boardRole(req, reply, req.params.id);
      if (!r) return;
      if (!canRunAi(r.role)) return reply.code(403).send({ error: 'forbidden' });
      const kind = req.params.kind;
      if (!isAiKind(kind)) return reply.code(404).send({ error: 'unknown ai action' });
      const parsed = (kind === 'diagram' ? diagramParams : selectionParams).safeParse(
        req.body ?? {},
      );
      if (!parsed.success) {
        return reply.code(400).send({ error: 'validation', issues: parsed.error.issues });
      }
      if (!aiLimiter.allow(r.actor)) {
        return reply.code(429).send({ error: 'too many AI requests, slow down' });
      }
      const day = new Date(Date.now() - 24 * 60 * 60 * 1000);
      if ((await opts.jobs.countForBoardSince(req.params.id, day)) >= AI_JOBS_PER_BOARD_PER_DAY) {
        return reply.code(429).send({ error: 'daily AI limit reached for this board' });
      }
      const header = req.headers['idempotency-key'];
      const key =
        typeof header === 'string' && /^[\w.:-]{1,100}$/.test(header) ? header : randomUUID();
      const isUser = verifyJwt(bearer(req) ?? '', opts.jwtSecret)?.typ === 'access';
      const res = await opts.jobs.enqueue({
        boardId: req.params.id,
        kind,
        params: parsed.data,
        idempotencyKey: key,
        requestedBy: isUser ? r.actor : null,
      });
      if (!res.ok) {
        return reply.code(409).send({ error: 'an AI job is already running on this board' });
      }
      if (res.created) await repo.audit(r.actor, `ai.${kind}`, req.params.id, { job: res.job.id });
      return reply.code(res.created ? 202 : 200).send(aiView(res.job));
    },
  );

  app.get<{ Params: { id: string } }>('/api/ai/jobs/:id', async (req, reply) => {
    const t = bearer(req);
    if (!t || !verifyJwt(t, opts.jwtSecret)) return reply.code(401).send({ error: 'unauthorized' });
    if (!UUID.test(req.params.id)) return reply.code(404).send({ error: 'job not found' });
    const job = await opts.jobs.get(req.params.id);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    const r = await boardRole(req, reply, job.boardId); // same access rules as the board itself
    if (!r) return;
    return aiView(job);
  });

  return app;
}
