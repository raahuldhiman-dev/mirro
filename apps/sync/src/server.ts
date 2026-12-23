import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import {
  canWriteDoc,
  batchBody,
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
  applyBatch,
  createObject,
  deleteObject,
  listObjects,
  patchObject,
} from './objects.js';
import type { Authenticator } from './auth.js';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

export interface ServerOptions {
  docs: DocManager;
  authenticate: Authenticator;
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

  const wss = new WebSocketServer({ noServer: true, maxPayload });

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
        wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, entry, grant.role));
      } catch (e) {
        log('upgrade failed', e);
        reject(socket, 500);
      }
    })();
  });

  function onConnection(ws: WebSocket, entry: DocEntry, role: Role) {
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
