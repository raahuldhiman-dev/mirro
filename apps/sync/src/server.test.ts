import { describe, it, expect, afterEach } from 'vitest';
import * as Y from 'yjs';
import WebSocket from 'ws';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import type { AddressInfo } from 'node:net';
import { DocManager } from './docs.js';
import { MemoryStore } from './store.js';
import { createSyncServer } from './server.js';
import { devAuthenticator } from './test-auth.js';

const B = '22222222-2222-2222-2222-222222222222';
const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((c) => c()));

async function start(store = new MemoryStore()) {
  const docs = new DocManager(store);
  const { server } = createSyncServer({
    docs,
    authenticate: devAuthenticator,
    internalSecret: 'x'.repeat(20),
    allowedOrigins: ['http://ok.test'],
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as AddressInfo).port;
  closers.push(() => server.close());
  return { docs, port, store };
}

/** Minimal Yjs ws client speaking the same protocol as the browser will. */
async function client(port: number, role: string, doc = 'content', origin?: string) {
  const ydoc = new Y.Doc();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${B}/${doc}?dev_role=${role}`, { origin });
  ws.binaryType = 'arraybuffer';
  closers.push(() => ws.close());
  ws.on('message', (d: ArrayBuffer) => {
    const dec = decoding.createDecoder(new Uint8Array(d));
    if (decoding.readVarUint(dec) !== 0) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.readSyncMessage(dec, enc, ydoc, 'remote');
    if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
  });
  ydoc.on('update', (u: Uint8Array, o: unknown) => {
    if (o === 'remote') return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, u);
    ws.send(encoding.toUint8Array(enc));
  });
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
    ws.once('unexpected-response', (_q, r) => rej(new Error(`HTTP ${r.statusCode}`)));
  });
  return { ydoc, ws };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('sync server', () => {
  it('two editors converge in realtime and the result is persisted', async () => {
    const { port, docs, store } = await start();
    const a = await client(port, 'editor');
    const b = await client(port, 'owner');
    await wait(100);
    a.ydoc.getMap('objects').set('s1', 'from-a');
    b.ydoc.getMap('objects').set('s2', 'from-b');
    await wait(200);
    expect(a.ydoc.getMap('objects').toJSON()).toEqual({ s1: 'from-a', s2: 'from-b' });
    expect(b.ydoc.getMap('objects').toJSON()).toEqual(a.ydoc.getMap('objects').toJSON());
    await docs.flush();
    const reloaded = await new DocManager(store).get(B, 'content');
    expect(reloaded.doc.getMap('objects').toJSON()).toEqual({ s1: 'from-a', s2: 'from-b' });
  });

  it('viewer and commenter writes to content are dropped (never reach server or peers)', async () => {
    const { port, docs } = await start();
    const editor = await client(port, 'editor');
    const viewer = await client(port, 'viewer');
    const commenter = await client(port, 'commenter');
    await wait(100);
    viewer.ydoc.getMap('objects').set('evil1', 1);
    commenter.ydoc.getMap('objects').set('evil2', 2);
    editor.ydoc.getMap('objects').set('good', 1);
    await wait(200);
    const server = (await docs.get(B, 'content')).doc.getMap('objects').toJSON();
    expect(server).toEqual({ good: 1 });
    expect(editor.ydoc.getMap('objects').toJSON()).toEqual({ good: 1 });
  });

  it('commenter can write the comments doc, viewer cannot', async () => {
    const { port, docs } = await start();
    const c = await client(port, 'commenter', 'comments');
    const v = await client(port, 'viewer', 'comments');
    await wait(100);
    c.ydoc.getArray('comments').push(['hello']);
    v.ydoc.getArray('comments').push(['nope']);
    await wait(200);
    expect((await docs.get(B, 'comments')).doc.getArray('comments').toJSON()).toEqual(['hello']);
  });

  it('rejects unauthenticated, bad-origin and bad-path upgrades', async () => {
    const { port } = await start();
    await expect(client(port, 'hacker')).rejects.toThrow('HTTP 401');
    await expect(client(port, 'editor', 'content', 'http://evil.test')).rejects.toThrow('HTTP 403');
    await expect(client(port, 'editor', 'secrets')).rejects.toThrow('HTTP 404');
  });

  it('malformed frames drop that peer but the server keeps serving', async () => {
    const { port } = await start();
    const bad = await client(port, 'editor');
    const closed = new Promise<number>((r) => bad.ws.once('close', (c) => r(c)));
    bad.ws.send(new Uint8Array([0, 99, 1, 2, 3]));
    expect(await closed).toBe(1003);
    const ok = await client(port, 'editor');
    expect(ok.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('survives a storm of random garbage frames and still syncs good data', async () => {
    const { port, docs } = await start();
    const good = await client(port, 'editor');
    good.ydoc.getMap('objects').set('keep', 1);
    await wait(100);
    let seed = 12345; // deterministic pseudo-random bytes
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    for (let i = 0; i < 40; i++) {
      const bad = await client(port, i % 2 ? 'editor' : 'viewer');
      bad.ws.on('error', () => undefined);
      const frame = new Uint8Array(1 + (rnd() % 300));
      for (let k = 0; k < frame.length; k++) frame[k] = rnd() & 0xff;
      if (i % 5 === 0) frame[0] = 0; // sync-protocol prefix: reaches the Yjs decoder
      bad.ws.send(frame);
      bad.ws.send(new Uint8Array(0));
    }
    await wait(300);
    const after = await client(port, 'editor');
    after.ydoc.getMap('objects').set('after', 2);
    await wait(200);
    expect((await docs.get(B, 'content')).doc.getMap('objects').toJSON()).toEqual({
      keep: 1,
      after: 2,
    });
    expect(good.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('closes a connection that sends an oversize frame', async () => {
    const docs = new DocManager(new MemoryStore());
    const { server } = createSyncServer({
      docs,
      authenticate: devAuthenticator,
      internalSecret: 'x'.repeat(20),
      allowedOrigins: [],
      maxPayloadBytes: 1024,
    });
    await new Promise<void>((r) => server.listen(0, r));
    closers.push(() => server.close());
    const port = (server.address() as AddressInfo).port;
    const c = await client(port, 'editor');
    const closed = new Promise<number>((r) => c.ws.once('close', (code) => r(code)));
    c.ws.send(new Uint8Array(5000));
    expect(await closed).toBe(1009); // message too big
  });

  it('internal routes require the secret; health is open', async () => {
    const { port } = await start();
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/internal/x`)).status).toBe(401);
    const ok = await fetch(`http://127.0.0.1:${port}/internal/x`, {
      headers: { 'x-internal-secret': 'x'.repeat(20) },
    });
    expect(ok.status).toBe(404); // authorised, but no such route
    for (const [m, path] of [
      ['GET', '/internal/boards/' + B + '/objects'],
      ['POST', '/internal/boards/' + B + '/objects'],
      ['POST', '/internal/boards/' + B + '/apply'],
    ] as const) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: m,
        body: m === 'POST' ? '{}' : undefined,
      });
      expect(r.status, `${m} ${path}`).toBe(401);
    }
  });
});
