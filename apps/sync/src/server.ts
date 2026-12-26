import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import {
  canWriteDoc,
  batchBody,
  commentsBody,
  createObjectSchema,
  isDocName,
  patchObjectSchema,
  type DocName,
  type Role,
} from '@mirro/shared';
import type { DocManager, DocEntry } from './docs.js';
import {
  BatchConflictError,
  BoardFullError,
  applyAiComments,
  applyBatch,
  createObject,
  deleteObject,
  listObjects,
  patchObject,
} from './objects.js';
import { restoreObjects } from './versions.js';
import type { Authenticator } from './auth.js';
import { watchComments, type Notifier } from './notify.js';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

export interface ServerOptions {
  docs: DocManager;
  authenticate: Authenticator;
  /** Records mentions and replies. Omitted in local runs without a database. */
  notifier?: Notifier;
  internalSecret: string;
  allowedOrigins: string[];
  maxPayloadBytes?: number;
  /** Max inbound messages per second per connection before it is dropped. */
  maxMsgPerSec?: number;
  log?: (msg: string, err?: unknown) => void;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function createSyncServer(opts: ServerOptions) {
  const log = opts.log ?? ((m, e) => console.error(m, e ?? ''));
  const maxPayload = opts.maxPayloadBytes ?? 1_048_576;
  const maxRate = opts.maxMsgPerSec ?? 200;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'sync', docs: opts.docs.size }));
      return;
    }
    if (url.pathname.startsWith('/internal/')) {
      const given = String(req.headers['x-internal-secret'] ?? '');
      if (!opts.internalSecret || !safeEqual(given, opts.internalSecret)) {
        res.writeHead(401).end();
        return;
      }
      void handleInternal(req, res, url).catch((e) => {
        log('internal error', e);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    res.writeHead(404).end();
  });

  /** /internal/boards/:id/objects[/:oid] - used by api (REST hooks) and worker (AI results). */
  async function handleInternal(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const dropM = /^\/internal\/boards\/([0-9a-fA-F-]{8,64})$/.exec(url.pathname);
    if (dropM) {
      if (req.method !== 'DELETE') return void res.writeHead(405).end();
      await opts.docs.drop(dropM[1]!);
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end('{"ok":true}');
    }
    const verM =
      /^\/internal\/boards\/([0-9a-fA-F-]{8,64})\/versions(?:\/([0-9a-fA-F-]{36}))?$/.exec(
        url.pathname,
      );
    if (verM) return handleVersions(req, res, verM[1]!, verM[2]);
    const stateM = /^\/internal\/boards\/([0-9a-fA-F-]{8,64})\/state$/.exec(url.pathname);
    if (stateM) {
      if (req.method !== 'GET') return void res.writeHead(405).end();
      const { doc } = await opts.docs.get(stateM[1]!, 'content');
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return void res.end(Buffer.from(Y.encodeStateAsUpdate(doc)));
    }
    const conM = /^\/internal\/boards\/([0-9a-fA-F-]{8,64})\/connections$/.exec(url.pathname);
    if (conM) {
      if (req.method !== 'DELETE') return void res.writeHead(405).end();
      opts.docs.disconnect(conM[1]!);
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end('{"ok":true}');
    }
    const comM = /^\/internal\/boards\/([0-9a-fA-F-]{8,64})\/comments$/.exec(url.pathname);
    if (comM) {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method !== 'POST') return reply(405, { error: 'method not allowed' });
      const raw = await readBody(req, 100_000);
      if (raw === null) return reply(413, { error: 'body too large' });
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch {
        return reply(400, { error: 'invalid json' });
      }
      const parsed = commentsBody.safeParse(parsedJson);
      if (!parsed.success) return reply(400, { error: 'validation' });
      const entry = await opts.docs.get(comM[1]!, 'comments');
      return reply(200, applyAiComments(entry.doc, parsed.data));
    }
    const applyM = /^\/internal\/boards\/([0-9a-fA-F-]{8,64})\/apply$/.exec(url.pathname);
    const m =
      applyM ??
      /^\/internal\/boards\/([0-9a-fA-F-]{8,64})\/objects(?:\/([0-9a-zA-Z-]{1,64}))?$/.exec(
        url.pathname,
      );
    if (!m) return void res.writeHead(404).end();
    const [, boardId, oid] = m as unknown as [string, string, string | undefined];
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let body: unknown;
    if (req.method === 'POST' || req.method === 'PATCH') {
      const raw = await readBody(req, 100_000);
      if (raw === null) return json(413, { error: 'body too large' });
      try {
        body = JSON.parse(raw);
      } catch {
        return json(400, { error: 'invalid json' });
      }
    }
    const { doc } = await opts.docs.get(boardId, 'content');
    if (applyM) {
      if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
      const parsed = batchBody.safeParse(body);
      if (!parsed.success) return json(400, { error: 'validation', issues: parsed.error.issues });
      // the board as it was before the AI touched it stays restorable
      const marks = doc.getMap('aijobs');
      if (!marks.has(parsed.data.jobId) && doc.getMap('objects').size > 0) {
        const entry = await opts.docs.get(boardId, 'content');
        await opts.docs
          .checkpoint(entry, 'auto', 'Before AI change')
          .catch((e) => log('version failed', e));
      }
      try {
        return json(200, applyBatch(doc, parsed.data));
      } catch (e) {
        if (e instanceof BatchConflictError) return json(409, { error: e.message });
        throw e;
      }
    }
    if (req.method === 'GET' && !oid) return json(200, { objects: listObjects(doc) });
    if (req.method === 'POST' && !oid) {
      const parsed = createObjectSchema.safeParse(body);
      if (!parsed.success) return json(400, { error: 'validation', issues: parsed.error.issues });
      try {
        return json(201, { id: createObject(doc, parsed.data) });
      } catch (e) {
        if (e instanceof BoardFullError) return json(409, { error: e.message });
        throw e;
      }
    }
    if (req.method === 'PATCH' && oid) {
      const parsed = patchObjectSchema.safeParse(body);
      if (!parsed.success) return json(400, { error: 'validation', issues: parsed.error.issues });
      const updated = patchObject(doc, oid, parsed.data);
      return updated ? json(200, updated) : json(404, { error: 'object not found' });
    }
    if (req.method === 'DELETE' && oid) {
      return deleteObject(doc, oid)
        ? json(200, { ok: true })
        : json(404, { error: 'object not found' });
    }
    json(405, { error: 'method not allowed' });
  }

  /** GET lists, POST {label} saves, POST /:vid restores. The api has already checked the role. */
  async function handleVersions(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    boardId: string,
    versionId: string | undefined,
  ) {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && !versionId)
      return json(200, { versions: await opts.docs.versions.list(boardId) });
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
    const entry = await opts.docs.get(boardId, 'content');
    if (!versionId) {
      let label = '';
      try {
        label = String(
          (JSON.parse((await readBody(req, 4_000)) || '{}') as { label?: unknown }).label ?? '',
        );
      } catch {
        return json(400, { error: 'invalid json' });
      }
      return json(
        201,
        await opts.docs.checkpoint(entry, 'manual', label.trim().slice(0, 80) || 'Saved version'),
      );
    }
    const version = await opts.docs.versions.get(boardId, versionId);
    if (!version) return json(404, { error: 'version not found' });
    await opts.docs.checkpoint(entry, 'auto', `Before restoring "${version.label}"`.slice(0, 80));
    restoreObjects(entry.doc, version.state, `restore-${randomUUID()}`);
    return json(200, { ok: true, objects: entry.doc.getMap('objects').size });
  }

  // A large board's first sync is mostly repetitive structure: compression shrinks it several
  // times over. No context takeover keeps per-connection memory flat; maxPayload applies to the
  // inflated size, so a compression bomb is still refused.
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload,
    perMessageDeflate: {
      threshold: 1024,
      serverNoContextTakeover: true,
      clientNoContextTakeover: true,
    },
  });

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://x');
        const m = /^\/ws\/([0-9a-fA-F-]{8,64})\/([a-z]+)$/.exec(url.pathname);
        if (!m || !isDocName(m[2])) return reject(socket, 404);
        const boardId = m[1]!;
        const docName = m[2] as DocName;

        // Cross-site WebSocket hijacking guard: browsers always send Origin.
        const origin = req.headers.origin;
        if (origin && !opts.allowedOrigins.includes(origin)) return reject(socket, 403);

        const grant = await opts.authenticate(req, boardId, url);
        if (!grant) return reject(socket, 401);

        const entry = await opts.docs.get(boardId, docName);
        wss.handleUpgrade(req, socket, head, (ws) =>
          onConnection(ws, entry, grant.role, grant.actor),
        );
      } catch (e) {
        log('upgrade failed', e);
        reject(socket, 500);
      }
    })();
  });

  const actors = new WeakMap<object, string>(); // socket -> verified person
  const watched = new WeakSet<Y.Doc>();

  function onConnection(ws: WebSocket, entry: DocEntry, role: Role, actor?: string) {
    if (actor) actors.set(ws, actor);
    if (opts.notifier && entry.name === 'comments' && !watched.has(entry.doc)) {
      watched.add(entry.doc);
      const actorOf = (o: unknown) => (o && typeof o === 'object' ? actors.get(o) : undefined);
      watchComments(entry.boardId, entry.doc, actorOf, opts.notifier, log);
    }
    const writable = canWriteDoc(role, entry.name);
    const controlled = new Set<number>(); // awareness client ids owned by this socket
    entry.conns.add(ws);
    ws.binaryType = 'arraybuffer';

    const send = (buf: Uint8Array) => {
      if (ws.readyState === ws.OPEN) ws.send(buf, (err) => err && ws.close());
    };

    const onDocUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === ws) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      send(encoding.toUint8Array(enc));
    };
    const onAwareness = (
      { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ) => {
      if (origin === ws) {
        added.forEach((c) => controlled.add(c));
        removed.forEach((c) => controlled.delete(c));
      }
      const changed = added.concat(updated, removed);
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        enc,
        awarenessProtocol.encodeAwarenessUpdate(entry.awareness, changed),
      );
      send(encoding.toUint8Array(enc));
    };
    entry.doc.on('update', onDocUpdate);
    entry.awareness.on('update', onAwareness);

    // Per-connection rate limit (fixed window).
    let windowStart = Date.now();
    let count = 0;

    ws.on('message', (data: ArrayBuffer) => {
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        count = 0;
      }
      if (++count > maxRate) return ws.close(1008, 'rate limit');

      try {
        const decoder = decoding.createDecoder(new Uint8Array(data));
        const type = decoding.readVarUint(decoder);
        if (type === MSG_SYNC) {
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, MSG_SYNC);
          const sub = decoding.readVarUint(decoder);
          if (sub === syncProtocol.messageYjsSyncStep1) {
            syncProtocol.readSyncStep1(decoder, enc, entry.doc);
          } else if (writable) {
            // step2 / update from a role that may write this doc
            if (sub === syncProtocol.messageYjsSyncStep2) {
              syncProtocol.readSyncStep2(decoder, entry.doc, ws);
            } else if (sub === syncProtocol.messageYjsUpdate) {
              syncProtocol.readUpdate(decoder, entry.doc, ws);
            } else throw new Error('bad sync message');
          }
          // Read-only roles: write frames are silently dropped; server state is untouched.
          if (encoding.length(enc) > 1) send(encoding.toUint8Array(enc));
        } else if (type === MSG_AWARENESS) {
          awarenessProtocol.applyAwarenessUpdate(
            entry.awareness,
            decoding.readVarUint8Array(decoder),
            ws,
          );
        } else {
          throw new Error('unknown message type');
        }
      } catch (e) {
        // Malformed frames never crash the process; the offending peer is dropped.
        log('bad frame', e);
        ws.close(1003, 'bad message');
      }
    });

    ws.on('close', () => {
      entry.doc.off('update', onDocUpdate);
      entry.awareness.off('update', onAwareness);
      awarenessProtocol.removeAwarenessStates(entry.awareness, [...controlled], null);
      entry.conns.delete(ws);
      entry.lastActive = Date.now();
      if (entry.conns.size === 0) opts.docs.autosave(entry);
    });
    ws.on('error', (e) => log('ws error', e));

    // Handshake: send our state vector so the client replies with what we lack, then awareness.
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeSyncStep1(enc, entry.doc);
    send(encoding.toUint8Array(enc));
    const states = entry.awareness.getStates();
    if (states.size > 0) {
      const a = encoding.createEncoder();
      encoding.writeVarUint(a, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        a,
        awarenessProtocol.encodeAwarenessUpdate(entry.awareness, [...states.keys()]),
      );
      send(encoding.toUint8Array(a));
    }
  }

  return { server, wss };
}

/** Reads a request body up to `max` bytes; null if it was larger. */
function readBody(req: http.IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        resolve(null);
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function reject(socket: import('node:stream').Duplex, status: number) {
  socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}
