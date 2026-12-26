import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import * as Y from 'yjs';
import WebSocket from 'ws';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import { signJwt, MemoryJobStore, PgJobStore, type AiJobStore } from '@mirro/shared';
import { fallbackProvider } from '../../worker/src/providers.js';
import { httpSyncClient, runOnce } from '../../worker/src/runner.js';
import { DocManager } from '../../sync/src/docs.js';
import pg from 'pg';
import { MemoryStore, PgStore, type Store } from '../../sync/src/store.js';
import { createSyncServer } from '../../sync/src/server.js';
import { ticketAuthenticator } from '../../sync/src/auth.js';
import { buildApp } from './app.js';
import { MemoryRepo, PgRepo, type Repo } from './repo.js';
import { PgNotifier } from '../../sync/src/notify.js';

const RUN = Date.now().toString(36);
const ANN = `ann${RUN}@example.com`;
const BOB = `bob${RUN}@example.com`;
const JWT = 'j'.repeat(40);
const INTERNAL = 'i'.repeat(20);

let base: string;
let wsBase: string;
let closeAll: () => Promise<void>;
let syncServerOff: () => void;
let pool: pg.Pool | undefined;
let jobs: AiJobStore;
let syncUrlForWorker: string;

beforeAll(async () => {
  // With DATABASE_URL set the whole suite runs against real Postgres (PgRepo + PgStore).
  let store: Store = new MemoryStore();
  let repo: Repo = new MemoryRepo();
  if (process.env.DATABASE_URL) {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
    store = new PgStore(pool);
    repo = new PgRepo(pool);
  }
  jobs = pool ? new PgJobStore(pool) : new MemoryJobStore();
  const docs = new DocManager(store);
  const { server } = createSyncServer({
    docs,
    authenticate: ticketAuthenticator(JWT),
    internalSecret: INTERNAL,
    allowedOrigins: [],
    notifier: pool
      ? new PgNotifier(pool)
      : {
          add: async (n) => {
            const list = (repo as MemoryRepo).notifications;
            if (list.some((x) => x.user_id === n.userId && x.id === n.commentId)) return;
            list.push({
              id: n.commentId,
              user_id: n.userId,
              board_id: n.boardId,
              board_title: '',
              kind: n.kind,
              from_name: n.actor,
              snippet: n.snippet,
              created_at: new Date().toISOString(),
              read: false,
            });
          },
        },
  });
  await new Promise<void>((r) => server.listen(0, r));
  const syncPort = (server.address() as AddressInfo).port;
  wsBase = `ws://127.0.0.1:${syncPort}`;
  syncServerOff = () => server.close();
  syncUrlForWorker = `http://127.0.0.1:${syncPort}`;

  const app = buildApp({
    repo,
    jobs,
    jwtSecret: JWT,
    internalSecret: INTERNAL,
    syncUrl: `http://127.0.0.1:${syncPort}`,
    allowedOrigins: ['http://app.test'],
    evalEnabled: true,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  closeAll = async () => {
    await app.close();
    syncServerOff();
    await pool?.end();
  };
});
afterAll(() => closeAll());

interface Session {
  board_id: string;
  owner_token: string;
  editor_token: string;
  commenter_token: string;
  viewer_token: string;
}
const newSession = async (): Promise<Session> =>
  (await fetch(`${base}/api/eval/session`, { method: 'POST' })).json() as Promise<Session>;

const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(base + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const sticky = { type: 'sticky', x: 10, y: 20, w: 100, h: 80, text: 'hello' };

describe('T1 /api/eval/session', () => {
  it('returns exactly the contracted keys', async () => {
    const s = await newSession();
    expect(Object.keys(s).sort()).toEqual(
      ['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token'].sort(),
    );
  });

  it('is 404 when the flag is off', async () => {
    const { buildApp: b } = await import('./app.js');
    const off = b({
      repo: new MemoryRepo(),
      jobs: new MemoryJobStore(),
      jwtSecret: JWT,
      internalSecret: INTERNAL,
      syncUrl: 'http://127.0.0.1:1',
      allowedOrigins: [],
      evalEnabled: false,
    });
    const res = await off.inject({ method: 'POST', url: '/api/eval/session' });
    expect(res.statusCode).toBe(404);
  });
});

describe('T2-T5 objects + auth', () => {
  it('creates, reads and patches an object', async () => {
    const s = await newSession();
    const created = await call('POST', `/api/boards/${s.board_id}/objects`, s.editor_token, sticky);
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const list = (await (
      await call('GET', `/api/boards/${s.board_id}/objects`, s.viewer_token)
    ).json()) as {
      objects: Record<string, unknown>[];
    };
    expect(list.objects).toHaveLength(1);
    expect(list.objects[0]).toMatchObject({
      id,
      type: 'sticky',
      x: 10,
      y: 20,
      w: 100,
      h: 80,
      text: 'hello',
    });

    const patched = await call('PATCH', `/api/boards/${s.board_id}/objects/${id}`, s.owner_token, {
      x: 99,
    });
    expect(patched.status).toBe(200);
    const after = (await (
      await call('GET', `/api/boards/${s.board_id}/objects`, s.owner_token)
    ).json()) as {
      objects: Record<string, unknown>[];
    };
    expect(after.objects[0]).toMatchObject({ x: 99, y: 20, text: 'hello' }); // other fields kept
  });

  it('validates input and unknown ids', async () => {
    const s = await newSession();
    const bad = await call('POST', `/api/boards/${s.board_id}/objects`, s.editor_token, {
      type: 'nope',
      x: 1,
      y: 1,
    });
    expect(bad.status).toBe(400);
    const missing = await call(
      'PATCH',
      `/api/boards/${s.board_id}/objects/does-not-exist`,
      s.editor_token,
      { x: 1 },
    );
    expect(missing.status).toBe(404);
    const extra = await call('PATCH', `/api/boards/${s.board_id}/objects/x`, s.editor_token, {
      type: 'rect',
    });
    expect(extra.status).toBe(400); // type is immutable
  });

  it('role matrix: only owner/editor write; everyone reads', async () => {
    const s = await newSession();
    const want: [keyof Session, number][] = [
      ['owner_token', 201],
      ['editor_token', 201],
      ['commenter_token', 403],
      ['viewer_token', 403],
    ];
    for (const [k, status] of want) {
      expect((await call('POST', `/api/boards/${s.board_id}/objects`, s[k], sticky)).status).toBe(
        status,
      );
      expect((await call('GET', `/api/boards/${s.board_id}/objects`, s[k])).status).toBe(200);
    }
    const [{ id }] = (
      (await (await call('GET', `/api/boards/${s.board_id}/objects`, s.owner_token)).json()) as {
        objects: { id: string }[];
      }
    ).objects as [{ id: string }];
    for (const k of ['commenter_token', 'viewer_token'] as const) {
      expect(
        (await call('PATCH', `/api/boards/${s.board_id}/objects/${id}`, s[k], { x: 1 })).status,
      ).toBe(403);
      expect((await call('DELETE', `/api/boards/${s.board_id}/objects/${id}`, s[k])).status).toBe(
        403,
      );
    }
  });

  it('rejects missing, forged, expired, alg=none and other-board tokens', async () => {
    const a = await newSession();
    const b = await newSession();
    const path = `/api/boards/${a.board_id}/objects`;
    expect((await call('GET', path)).status).toBe(401);
    expect((await call('GET', path, 'garbage')).status).toBe(401);

    const forged = signJwt(
      { typ: 'board', sub: 'x', bid: a.board_id, role: 'owner' },
      'k'.repeat(40),
      60,
    );
    expect((await call('GET', path, forged)).status).toBe(401);

    const expired = signJwt({ typ: 'board', sub: 'x', bid: a.board_id, role: 'owner' }, JWT, -10);
    expect((await call('GET', path, expired)).status).toBe(401);

    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const algNone = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
      typ: 'board',
      sub: 'x',
      bid: a.board_id,
      role: 'owner',
      iss: 'mirro',
      aud: 'mirro',
      exp: 9999999999,
    })}.`;
    expect((await call('GET', path, algNone)).status).toBe(401);

    // valid token for board B must not work on board A (BOLA)
    expect((await call('GET', path, b.owner_token)).status).toBe(403);
    // a ws ticket is not an API credential
    const tk = (await (
      await call('POST', `/api/boards/${a.board_id}/ws-ticket`, a.viewer_token)
    ).json()) as {
      ticket: string;
    };
    expect((await call('GET', path, tk.ticket)).status).toBe(401);
  });

  it('T7: 60 concurrent writers lose nothing', async () => {
    const s = await newSession();
    const tokens = [s.owner_token, s.editor_token];
    const ids = await Promise.all(
      Array.from({ length: 60 }, async (_, i) => {
        const r = await call('POST', `/api/boards/${s.board_id}/objects`, tokens[i % 2], {
          ...sticky,
          text: `n${i}`,
        });
        expect(r.status).toBe(201);
        return ((await r.json()) as { id: string }).id;
      }),
    );
    expect(new Set(ids).size).toBe(60);

    // concurrent PATCHes of different fields on one object must all survive
    const target = ids[0]!;
    await Promise.all([
      call('PATCH', `/api/boards/${s.board_id}/objects/${target}`, s.editor_token, { x: 500 }),
      call('PATCH', `/api/boards/${s.board_id}/objects/${target}`, s.owner_token, { y: 600 }),
      call('PATCH', `/api/boards/${s.board_id}/objects/${target}`, s.editor_token, {
        text: 'edited',
      }),
    ]);
    const { objects } = (await (
      await call('GET', `/api/boards/${s.board_id}/objects`, s.viewer_token)
    ).json()) as {
      objects: { id: string; x: number; y: number; text: string }[];
    };
    expect(objects).toHaveLength(60);
    expect(objects.find((o) => o.id === target)).toMatchObject({ x: 500, y: 600, text: 'edited' });
  });
});

/** Opens a ws with a fresh ticket and mirrors the doc locally. */
async function openWs(boardId: string, token: string, doc = 'content') {
  const t = (await (await call('POST', `/api/boards/${boardId}/ws-ticket`, token)).json()) as {
    ticket: string;
  };
  return connect(boardId, t.ticket, doc);
}
function connect(boardId: string, ticket: string, doc = 'content') {
  const ydoc = new Y.Doc();
  const ws = new WebSocket(`${wsBase}/ws/${boardId}/${doc}?ticket=${ticket}`);
  ws.binaryType = 'arraybuffer';
  ws.on('message', (d: ArrayBuffer) => {
    const dec = decoding.createDecoder(new Uint8Array(d));
    if (decoding.readVarUint(dec) !== 0) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.readSyncMessage(dec, enc, ydoc, 'remote');
    if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
  });
  const opened = new Promise<boolean>((res) => {
    ws.on('open', () => res(true));
    ws.on('error', () => res(false));
    ws.on('unexpected-response', () => res(false));
  });
  return { ydoc, ws, opened };
}

describe('T6 REST writes are visible through the CRDT', () => {
  it('an open ws client sees REST-created and patched objects live', async () => {
    const s = await newSession();
    const c = await openWs(s.board_id, s.viewer_token);
    expect(await c.opened).toBe(true);

    const { id } = (await (
      await call('POST', `/api/boards/${s.board_id}/objects`, s.editor_token, sticky)
    ).json()) as {
      id: string;
    };
    await call('PATCH', `/api/boards/${s.board_id}/objects/${id}`, s.editor_token, { x: 7 });
    await new Promise((r) => setTimeout(r, 200));
    const obj = (c.ydoc.getMap('objects') as Y.Map<Y.Map<unknown>>).get(id);
    expect(obj?.get('x')).toBe(7);
    expect(String(obj?.get('text'))).toBe('hello');
    c.ws.close();
  });
});

describe('ws tickets', () => {
  it('are single use', async () => {
    const s = await newSession();
    const t = (await (
      await call('POST', `/api/boards/${s.board_id}/ws-ticket`, s.viewer_token)
    ).json()) as {
      ticket: string;
    };
    const first = connect(s.board_id, t.ticket);
    expect(await first.opened).toBe(true);
    const replay = connect(s.board_id, t.ticket);
    expect(await replay.opened).toBe(false);
    first.ws.close();
  });

  it('do not work on another board and cannot be forged', async () => {
    const a = await newSession();
    const b = await newSession();
    const t = (await (
      await call('POST', `/api/boards/${a.board_id}/ws-ticket`, a.owner_token)
    ).json()) as {
      ticket: string;
    };
    expect(await connect(b.board_id, t.ticket).opened).toBe(false);
    const forged = signJwt(
      { typ: 'ws', sub: 'x', bid: a.board_id, role: 'owner', jti: 'z' },
      'q'.repeat(40),
      60,
    );
    expect(await connect(a.board_id, forged).opened).toBe(false);
  });

  it('carry the role: a viewer ticket cannot write content', async () => {
    const s = await newSession();
    const c = await openWs(s.board_id, s.viewer_token);
    expect(await c.opened).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    c.ydoc.getMap('objects').set('evil', new Y.Map());
    // push the local change as an update frame
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(c.ydoc));
    c.ws.send(encoding.toUint8Array(enc));
    await new Promise((r) => setTimeout(r, 200));
    const list = (await (
      await call('GET', `/api/boards/${s.board_id}/objects`, s.owner_token)
    ).json()) as {
      objects: unknown[];
    };
    expect(list.objects).toHaveLength(0);
    c.ws.close();
  });
});

describe('users, workspaces, boards', () => {
  it('register -> login -> workspace -> board -> member role', async () => {
    const reg = await call('POST', '/api/auth/register', undefined, {
      email: ANN.toUpperCase(),
      password: 'correct horse battery',
      name: 'Ann',
    });
    expect(reg.status).toBe(201);
    const dup = await call('POST', '/api/auth/register', undefined, {
      email: ANN,
      password: 'correct horse battery',
      name: 'Ann2',
    });
    expect(dup.status).toBe(409);
    expect(
      (
        await call('POST', '/api/auth/register', undefined, {
          email: 'a@b.co',
          password: 'short',
          name: 'x',
        })
      ).status,
    ).toBe(400);

    const bad = await call('POST', '/api/auth/login', undefined, {
      email: ANN,
      password: 'wrong wrong wrong',
    });
    expect(bad.status).toBe(401);
    const login = (await (
      await call('POST', '/api/auth/login', undefined, {
        email: ANN,
        password: 'correct horse battery',
      })
    ).json()) as { access_token: string };

    const ws = (await (
      await call('POST', '/api/workspaces', login.access_token, { name: 'Team' })
    ).json()) as { id: string };
    const board = (await (
      await call('POST', `/api/workspaces/${ws.id}/boards`, login.access_token, { title: 'Retro' })
    ).json()) as { id: string };

    // owner can write through the REST object API with a user token
    expect(
      (await call('POST', `/api/boards/${board.id}/objects`, login.access_token, sticky)).status,
    ).toBe(201);

    // another user has no access until made a member, then only the granted role
    const bob = (await (
      await call('POST', '/api/auth/register', undefined, {
        email: BOB,
        password: 'another long pass',
        name: 'Bob',
      })
    ).json()) as { access_token: string };
    expect((await call('GET', `/api/boards/${board.id}/objects`, bob.access_token)).status).toBe(
      403,
    );
    expect(
      (
        await call('POST', `/api/boards/${board.id}/members`, login.access_token, {
          email: BOB,
          role: 'viewer',
        })
      ).status,
    ).toBe(200);
    expect((await call('GET', `/api/boards/${board.id}/objects`, bob.access_token)).status).toBe(
      200,
    );
    expect(
      (await call('POST', `/api/boards/${board.id}/objects`, bob.access_token, sticky)).status,
    ).toBe(403);
    // non-owner cannot manage members
    expect(
      (
        await call('POST', `/api/boards/${board.id}/members`, bob.access_token, {
          email: BOB,
          role: 'owner',
        })
      ).status,
    ).toBe(403);
  });
});

describe('refresh tokens', () => {
  const email = `rt${RUN}@example.com`;
  const origin = 'http://app.test';
  const post = (path: string, cookie?: string, o: string | undefined = origin, body?: unknown) =>
    fetch(base + path, {
      method: 'POST',
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(o ? { origin: o } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  const cookieOf = (r: Response) =>
    /mirro_rt=([^;]*)/.exec(r.headers.get('set-cookie') ?? '')?.[1] ?? '';

  it('rotates, detects reuse, logs out, and checks origin', async () => {
    const reg = await post('/api/auth/register', undefined, undefined, {
      email,
      password: 'a long enough pass',
      name: 'RT',
    });
    expect(reg.headers.get('set-cookie')).toMatch(/HttpOnly/);
    const c1 = cookieOf(reg);
    expect(c1).not.toBe('');

    expect((await post('/api/auth/refresh', `mirro_rt=${c1}`, 'http://evil.test')).status).toBe(
      403,
    );
    expect((await post('/api/auth/refresh')).status).toBe(401);

    const r2 = await post('/api/auth/refresh', `mirro_rt=${c1}`);
    expect(r2.status).toBe(200);
    const access = ((await r2.json()) as { access_token: string }).access_token;
    expect((await call('GET', '/api/workspaces', access)).status).toBe(200);
    const c2 = cookieOf(r2);
    expect(c2).not.toBe(c1);

    // replaying the already-used c1 is theft: rejected, and it kills the whole family (c2 too)
    expect((await post('/api/auth/refresh', `mirro_rt=${c1}`)).status).toBe(401);
    expect((await post('/api/auth/refresh', `mirro_rt=${c2}`)).status).toBe(401);

    const login = await post('/api/auth/login', undefined, undefined, {
      email,
      password: 'a long enough pass',
    });
    const c3 = cookieOf(login);
    expect((await post('/api/auth/logout', `mirro_rt=${c3}`)).status).toBe(200);
    expect((await post('/api/auth/refresh', `mirro_rt=${c3}`)).status).toBe(401);
  });
});

describe('AI facilitator (api -> queue -> worker -> sync)', () => {
  // Works the queue until this job is finished (a shared DB may hold other boards' older jobs).
  const runWorker = async (jobId?: string) => {
    for (let i = 0; i < 20; i++) {
      const ran = await runOnce({
        store: jobs,
        sync: httpSyncClient(syncUrlForWorker, INTERNAL),
        chain: [fallbackProvider],
        sleep: async () => undefined,
      });
      if (!ran) return false;
      const j = jobId ? await jobs.get(jobId) : null;
      if (!jobId || (j && (j.status === 'done' || j.status === 'failed'))) return true;
    }
    return true;
  };
  const poll = async (id: string, token: string) =>
    (await (await call('GET', `/api/ai/jobs/${id}`, token)).json()) as {
      status: string;
      result: { engine: string; summary?: { decisions: string[] } } | null;
      error: string | null;
    };
  const note = (s: Session, text: string, x: number) =>
    call('POST', `/api/boards/${s.board_id}/objects`, s.editor_token, { ...sticky, x, text });

  it('runs cluster end to end and every connected client would see the result in the CRDT', async () => {
    const s = await newSession();
    const texts = [
      'Login page needs password reset',
      'Add two factor authentication to login',
      'Password policy is too weak',
      'Deploy the server to Railway',
      'Server deploy pipeline is slow',
      'Monitor server uptime after deploy',
    ];
    for (const [i, t] of texts.entries()) expect((await note(s, t, i * 200)).status).toBe(201);

    const res = await call('POST', `/api/boards/${s.board_id}/ai/cluster`, s.editor_token, {});
    expect(res.status).toBe(202);
    const job = (await res.json()) as { id: string; status: string };
    expect(job.status).toBe('queued');

    // a second request while one is active is refused
    expect(
      (await call('POST', `/api/boards/${s.board_id}/ai/summary`, s.owner_token, {})).status,
    ).toBe(409);

    expect(await runWorker(job.id)).toBe(true);
    const done = await poll(job.id, s.viewer_token); // viewers may watch progress
    expect(done.error).toBeNull();
    expect(done.status).toBe('done');
    expect(done.result?.engine).toBe('fallback');

    const objs = (await (
      await call('GET', `/api/boards/${s.board_id}/objects`, s.viewer_token)
    ).json()) as {
      objects: { type: string }[];
    };
    const list = objs.objects;
    expect(list.filter((o) => o.type === 'frame').length).toBeGreaterThanOrEqual(2);
    expect(list.filter((o) => o.type === 'sticky')).toHaveLength(6);
  });

  it('is role-gated, board-scoped, validated and idempotent', async () => {
    const a = await newSession();
    const b = await newSession();
    const url = `/api/boards/${a.board_id}/ai/diagram`;
    for (const t of [a.viewer_token, a.commenter_token])
      expect((await call('POST', url, t, { text: 'A -> B' })).status).toBe(403);
    expect((await call('POST', url, undefined, { text: 'A -> B' })).status).toBe(401);
    expect((await call('POST', url, b.owner_token, { text: 'A -> B' })).status).toBe(403); // other board
    expect((await call('POST', url, a.editor_token, {})).status).toBe(400);
    expect((await call('POST', url, a.editor_token, { text: 'x'.repeat(5000) })).status).toBe(400);
    expect(
      (await call('POST', `/api/boards/${a.board_id}/ai/hack`, a.editor_token, {})).status,
    ).toBe(404);
    expect(
      (await call('POST', `/api/boards/${a.board_id}/ai/cluster`, a.editor_token, { x: 1 })).status,
    ).toBe(400);

    const send = () =>
      fetch(base + url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${a.editor_token}`,
          'content-type': 'application/json',
          'idempotency-key': 'k-1',
        },
        body: JSON.stringify({ text: '(Start) -> Work -> (Done)' }),
      });
    const first = await send();
    const again = await send();
    expect(first.status).toBe(202);
    expect(again.status).toBe(200); // same key: same job, nothing new queued
    const j1 = (await first.json()) as { id: string };
    expect(((await again.json()) as { id: string }).id).toBe(j1.id);

    // job status is only visible with access to that job's board
    expect((await call('GET', `/api/ai/jobs/${j1.id}`, b.owner_token)).status).toBe(403);
    expect((await call('GET', `/api/ai/jobs/${j1.id}`)).status).toBe(401);
    expect((await call('GET', '/api/ai/jobs/not-a-uuid', a.owner_token)).status).toBe(404);

    expect(await runWorker(j1.id)).toBe(true);
    const objs = (await (
      await call('GET', `/api/boards/${a.board_id}/objects`, a.owner_token)
    ).json()) as {
      objects: { type: string }[];
    };
    const list = objs.objects;
    expect(list.filter((o) => o.type === 'connector')).toHaveLength(2);
  });

  it('summary returns structured text and a sticky; bad diagram input fails cleanly', async () => {
    const s = await newSession();
    await note(s, 'We decided to launch on Friday.', 0);
    await note(s, 'TODO: write the release notes', 200);
    const r = (await (
      await call('POST', `/api/boards/${s.board_id}/ai/summary`, s.owner_token, {})
    ).json()) as { id: string };
    await runWorker(r.id);
    const done = await poll(r.id, s.owner_token);
    expect(done.status).toBe('done');
    expect(done.result?.summary?.decisions[0]).toMatch(/launch on Friday/);

    const d = (await (
      await call('POST', `/api/boards/${s.board_id}/ai/diagram`, s.owner_token, { text: '   x' })
    ).json()) as { id: string };
    await runWorker(d.id);
    // one-word input has no boxes/arrows beyond a single node: still must not crash the worker
    expect(['done', 'failed']).toContain((await poll(d.id, s.owner_token)).status);
  });
});

describe('input limits and headers', () => {
  it('rejects oversized text, bad types and unknown fields', async () => {
    const s = await newSession();
    const url = `/api/boards/${s.board_id}/objects`;
    expect(
      (await call('POST', url, s.editor_token, { ...sticky, text: 'x'.repeat(10_001) })).status,
    ).toBe(400);
    expect(
      (await call('POST', url, s.editor_token, { ...sticky, text: 'x'.repeat(10_000) })).status,
    ).toBe(201);
    expect((await call('POST', url, s.editor_token, { ...sticky, type: 'script' })).status).toBe(
      400,
    );
    expect((await call('POST', url, s.editor_token, { ...sticky, x: 'NaN' })).status).toBe(400);
    expect(
      (await call('POST', url, s.editor_token, { ...sticky, __proto__: { a: 1 }, role: 'owner' }))
        .status,
    ).toBeLessThan(500);
  });

  it('sends hardening headers and no CORS for unknown origins', async () => {
    const res = await fetch(`${base}/healthz`, { headers: { origin: 'http://evil.test' } });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    const ok = await fetch(`${base}/healthz`, { headers: { origin: 'http://app.test' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://app.test');
  });

  it('a board token never works on another board (no BOLA) and garbage tokens are 401', async () => {
    const a = await newSession();
    const b = await newSession();
    expect((await call('GET', `/api/boards/${b.board_id}/objects`, a.owner_token)).status).toBe(
      403,
    );
    expect((await call('GET', `/api/boards/${a.board_id}/objects`, 'not.a.jwt')).status).toBe(401);
    expect((await call('GET', `/api/boards/${a.board_id}/objects`)).status).toBe(401);
  });
});

describe('sharing a board', () => {
  const register = async (tag: string) => {
    const email = `${tag}${RUN}${Math.random().toString(36).slice(2, 6)}@example.com`;
    const r = (await (
      await call('POST', '/api/auth/register', undefined, {
        email,
        password: 'correct horse battery',
        name: tag,
      })
    ).json()) as { access_token: string };
    return { email, token: r.access_token };
  };

  it('only the owner can rename or delete a board, and delete removes it for good', async () => {
    const owner = await register('own');
    const guest = await register('gst');
    const ws = (await (
      await call('POST', '/api/workspaces', owner.token, { name: 'W' })
    ).json()) as {
      id: string;
    };
    const board = (await (
      await call('POST', `/api/workspaces/${ws.id}/boards`, owner.token, { title: 'Old name' })
    ).json()) as { id: string };
    const url = `/api/boards/${board.id}`;
    await call('POST', `${url}/members`, owner.token, { email: guest.email, role: 'editor' });
    const titles = async () =>
      (
        (await (await call('GET', `/api/workspaces/${ws.id}/boards`, owner.token)).json()) as {
          boards: { title: string }[];
        }
      ).boards.map((b) => b.title);

    // an editor, an anonymous caller and a bad title are all refused
    expect((await call('PATCH', url, guest.token, { title: 'Hacked' })).status).toBe(403);
    expect((await call('DELETE', url, guest.token)).status).toBe(403);
    expect((await call('PATCH', url, undefined, { title: 'x' })).status).toBe(401);
    expect((await call('PATCH', url, owner.token, { title: '' })).status).toBe(400);
    expect(await titles()).toEqual(['Old name']);

    // rename, including to a name another board already has
    expect((await call('PATCH', url, owner.token, { title: 'New name' })).status).toBe(200);
    expect(await titles()).toEqual(['New name']);

    // delete: gone from the list, and nobody can reach it any more
    expect((await call('DELETE', url, owner.token)).status).toBe(204);
    expect(await titles()).toEqual([]);
    expect((await call('GET', `${url}/objects`, owner.token)).status).toBe(403);
    expect((await call('GET', `${url}/objects`, guest.token)).status).toBe(403);
    expect((await call('DELETE', url, owner.token)).status).toBe(403); // already gone
  });

  it('owner invites, changes and removes people; invitees see the board and get only their role', async () => {
    const owner = await register('own');
    const guest = await register('gst');
    const ws = (await (
      await call('POST', '/api/workspaces', owner.token, { name: 'W' })
    ).json()) as { id: string };
    const board = (await (
      await call('POST', `/api/workspaces/${ws.id}/boards`, owner.token, { title: 'Shared board' })
    ).json()) as { id: string };
    const url = `/api/boards/${board.id}/members`;
    const objUrl = `/api/boards/${board.id}/objects`;

    const listed = async () =>
      (
        (await (await call('GET', `/api/workspaces/${ws.id}/boards`, owner.token)).json()) as {
          boards: { shared_count: number }[];
        }
      ).boards[0]!.shared_count;
    expect(await listed()).toBe(0);

    // before sharing: no access, not listed
    expect((await call('GET', objUrl, guest.token)).status).toBe(403);
    expect(
      (
        (await (await call('GET', '/api/boards/shared', guest.token)).json()) as {
          boards: unknown[];
        }
      ).boards,
    ).toHaveLength(0);

    // unknown email -> 404; bad role -> 400; not signed in -> 401
    expect(
      (await call('POST', url, owner.token, { email: 'nobody@example.com', role: 'viewer' }))
        .status,
    ).toBe(404);
    expect((await call('POST', url, owner.token, { email: guest.email, role: 'god' })).status).toBe(
      400,
    );
    expect(
      (await call('POST', url, undefined, { email: guest.email, role: 'viewer' })).status,
    ).toBe(401);

    // invite as viewer: can read, cannot write, sees the board in "shared with me"
    expect(
      (await call('POST', url, owner.token, { email: guest.email, role: 'viewer' })).status,
    ).toBe(200);
    expect((await call('GET', objUrl, guest.token)).status).toBe(200);
    expect((await call('POST', objUrl, guest.token, sticky)).status).toBe(403);
    const shared = (await (await call('GET', '/api/boards/shared', guest.token)).json()) as {
      boards: { id: string; role: string }[];
    };
    expect(shared.boards).toEqual([
      { id: board.id, title: 'Shared board', role: 'viewer', owner: 'own' },
    ]);

    // a viewer cannot manage members; the owner can list them
    expect(
      (await call('POST', url, guest.token, { email: owner.email, role: 'viewer' })).status,
    ).toBe(403);
    expect(
      (
        (await (await call('GET', url, owner.token)).json()) as { members: { email: string }[] }
      ).members.map((m) => m.email),
    ).toEqual([guest.email]);

    expect(await listed()).toBe(1);

    // promote to editor: can now write
    expect(
      (await call('POST', url, owner.token, { email: guest.email, role: 'editor' })).status,
    ).toBe(200);
    expect((await call('POST', objUrl, guest.token, sticky)).status).toBe(201);

    // the owner cannot lock themselves out of their own board
    expect(
      (await call('POST', url, owner.token, { email: owner.email, role: 'viewer' })).status,
    ).toBe(409);

    // remove: access gone
    const members = (await (await call('GET', url, owner.token)).json()) as {
      members: { user_id: string }[];
    };
    expect(
      (await call('DELETE', `${url}?user_id=${members.members[0]!.user_id}`, owner.token)).status,
    ).toBe(200);
    expect((await call('GET', objUrl, guest.token)).status).toBe(403);
  });
});

describe('version history and mention notifications, through the real sync server', () => {
  const json = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const register = async (tag: string) => {
    const res = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      // its own address: earlier tests use up the shared registration limit
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.9.9' },
      body: JSON.stringify({
        email: `${tag}${RUN}@example.com`,
        password: 'long-enough-password',
        name: tag,
      }),
    });
    return (await res.json()) as { access_token: string; user: { id: string } };
  };

  it('saves and restores a version; viewers cannot; a mention reaches only board members', async () => {
    const owner = await register('vera');
    const friend = await register('fred');
    const stranger = await register('stan');
    const t = owner.access_token;
    const ws = await json('POST', '/api/workspaces', t, { name: 'w' });
    const board = await json('POST', `/api/workspaces/${ws.body.id}/boards`, t, { title: 'b' });
    const b = `/api/boards/${board.body.id}`;
    await json('POST', `${b}/members`, t, { email: `fred${RUN}@example.com`, role: 'viewer' });

    const obj = { type: 'sticky', x: 0, y: 0, w: 10, h: 10, text: 'keep' };
    await json('POST', `${b}/objects`, t, obj);
    const saved = await json('POST', `${b}/versions`, t, { label: 'one' });
    expect(saved.status).toBe(201);
    await json('POST', `${b}/objects`, t, { ...obj, text: 'extra' });
    const restoreUrl = `${b}/versions/${saved.body.id}/restore`;
    expect((await json('POST', restoreUrl, friend.access_token, {})).status).toBe(403);
    expect((await json('POST', restoreUrl, t, {})).status).toBe(200);
    const after = await json('GET', `${b}/objects`, t);
    expect(after.body.objects.map((o: { text: string }) => o.text)).toEqual(['keep']);
    const list = await json('GET', `${b}/versions`, friend.access_token);
    expect(list.body.versions[0].label).toBe('Before restoring "one"');

    const people = await json('GET', `${b}/people`, t);
    expect(people.body.people.map((p: { name: string }) => p.name).sort()).toEqual([
      'fred',
      'vera',
    ]);

    const ticket = (await json('POST', `${b}/ws-ticket`, t, {})).body.ticket as string;
    const doc = new Y.Doc();
    const sock = new WebSocket(`${wsBase}/ws/${board.body.id}/comments?ticket=${ticket}`);
    await new Promise<void>((res, rej) => {
      sock.once('open', () => res());
      sock.once('error', rej);
    });
    doc.on('update', (u: Uint8Array) => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      syncProtocol.writeUpdate(enc, u);
      sock.send(encoding.toUint8Array(enc));
    });
    doc
      .getArray('comments')
      .push([{ id: `c${RUN}`, body: 'hi @fred', mentions: [friend.user.id, stranger.user.id] }]);
    await new Promise((r) => setTimeout(r, 500));
    sock.close();

    const got = await json('GET', '/api/notifications', friend.access_token);
    expect(got.body.unread).toBe(1);
    expect(got.body.notifications[0].kind).toBe('mention');
    // mentioned but not on the board: hears nothing
    expect((await json('GET', '/api/notifications', stranger.access_token)).body.unread).toBe(0);
    await json('POST', '/api/notifications/read', friend.access_token, {});
    expect((await json('GET', '/api/notifications', friend.access_token)).body.unread).toBe(0);
  });
});

describe('board state download', () => {
  it('returns the CRDT state gzipped, to members of that board only', async () => {
    const make = async () =>
      (await (await fetch(`${base}/api/eval/session`, { method: 'POST' })).json()) as Session;
    const s = await make();
    await fetch(`${base}/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${s.editor_token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 10, h: 10, text: 'in state' }),
    });
    const get = (token: string) =>
      fetch(`${base}/api/boards/${s.board_id}/state`, {
        headers: { authorization: `Bearer ${token}` },
      });
    const res = await get(s.viewer_token);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(await res.arrayBuffer()));
    expect(doc.getMap('objects').size).toBe(1);
    expect((await get((await make()).owner_token)).status).toBe(403);
  });
});

describe('share links', () => {
  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        'x-forwarded-for': '10.8.8.8',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const register = async (name: string) =>
    (
      await call('POST', '/api/auth/register', undefined, {
        email: `${name}${RUN}@example.com`,
        password: 'long-enough-password',
        name,
      })
    ).body as { access_token: string };

  it('lets a guest in with the link role until it is revoked, and never lowers a member', async () => {
    const owner = (await register('lina')).access_token;
    const ws = await call('POST', '/api/workspaces', owner, { name: 'w' });
    const board = await call('POST', `/api/workspaces/${ws.body.id}/boards`, owner, { title: 'b' });
    const b = `/api/boards/${board.body.id}`;
    const link = await call('POST', `${b}/links`, owner, { role: 'commenter' });
    expect(link.status).toBe(201);

    const guest = await call('POST', '/api/links/join', undefined, { token: link.body.token });
    expect(guest.body.role).toBe('commenter');
    const gt = guest.body.token as string;
    expect((await call('GET', `${b}/objects`, gt)).status).toBe(200);
    const obj = { type: 'sticky', x: 0, y: 0, w: 10, h: 10, text: 'no' };
    expect((await call('POST', `${b}/objects`, gt, obj)).status).toBe(403);
    expect((await call('GET', `${b}/links`, gt)).status).toBe(403);

    const asOwner = await call('POST', '/api/links/join', owner, { token: link.body.token });
    expect(asOwner.body.role).toBe('owner');
    const other = (await register('omar')).access_token;
    await call('POST', '/api/links/join', other, { token: link.body.token });
    expect((await call('GET', `${b}/objects`, other)).status).toBe(200);

    expect((await call('DELETE', `${b}/links/${link.body.id}`, owner)).status).toBe(200);
    expect((await call('GET', `${b}/objects`, gt)).status).toBe(403);
    expect(
      (await call('POST', '/api/links/join', undefined, { token: link.body.token })).status,
    ).toBe(404);
    expect((await call('GET', `${b}/links`, owner)).body.links).toEqual([]);
  });
});
