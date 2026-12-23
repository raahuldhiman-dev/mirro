// End-to-end smoke test for a running deployment (local or LIVE). Node only, no browser.
//   node scripts/live-smoke.mjs https://api.example.com https://sync.example.com [--no-ai]
// Exits non-zero on the first failed check. Safe to run repeatedly: it only creates eval boards.
import * as Y from 'yjs';
import WebSocket from 'ws';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const skipAi = process.argv.includes('--no-ai');
const api = (args[0] ?? 'http://localhost:4000').replace(/\/$/, '');
const sync = (args[1] ?? 'http://localhost:4001').replace(/\/$/, '');

process.on('uncaughtException', (e) => {
  if (e.message !== 'smoke check failed') console.error(e);
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 200);
});

let n = 0;
const ok = (name, cond, extra = '') => {
  n++;
  if (!cond) {
    console.error(`FAIL ${n}. ${name} ${extra}`);
    process.exitCode = 1;
    throw new Error('smoke check failed'); // exit code 1 without process.exit (avoids a libuv assertion on Windows)
  }
  console.log(`ok   ${n}. ${name}`);
};
const call = async (method, path, token, body, base = api) => {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})), headers: res.headers };
};

// 1. health
ok('api /healthz', (await call('GET', '/healthz')).body.ok === true);
ok('sync /healthz', (await call('GET', '/healthz', undefined, undefined, sync)).body.ok === true);

// 2. internal routes are closed to the public
ok(
  'sync /internal needs the secret',
  (await call('GET', '/internal/boards/x/objects', undefined, undefined, sync)).status === 401,
);

// 3. T1 eval session
const s = (await call('POST', '/api/eval/session')).body;
const keys = Object.keys(s).sort().join(',');
ok(
  'T1 eval session shape',
  keys === 'board_id,commenter_token,editor_token,owner_token,viewer_token',
  keys,
);
const B = s.board_id;

// 4. T2-T4 objects + roles
const sticky = { type: 'sticky', x: 10, y: 20, w: 160, h: 120, text: 'smoke' };
const created = await call('POST', `/api/boards/${B}/objects`, s.editor_token, sticky);
ok('T3 editor can create', created.status === 201, String(created.status));
const oid = created.body.id;
ok(
  'T2 list contains it',
  (await call('GET', `/api/boards/${B}/objects`, s.viewer_token)).body.objects.some(
    (o) => o.id === oid,
  ),
);
const patched = await call('PATCH', `/api/boards/${B}/objects/${oid}`, s.owner_token, { x: 99 });
ok(
  'T4 patch changes only given fields',
  patched.body.x === 99 && patched.body.y === 20 && patched.body.text === 'smoke',
);
for (const who of ['viewer_token', 'commenter_token']) {
  ok(
    `${who} cannot write`,
    (await call('POST', `/api/boards/${B}/objects`, s[who], sticky)).status === 403,
  );
}
ok('no token is 401', (await call('GET', `/api/boards/${B}/objects`)).status === 401);
const other = (await call('POST', '/api/eval/session')).body;
ok(
  'token for another board is 403',
  (await call('GET', `/api/boards/${B}/objects`, other.owner_token)).status === 403,
);

// 5. WebSocket convergence: a CRDT client and a REST write see each other
async function crdt(token) {
  const t = (await call('POST', `/api/boards/${B}/ws-ticket`, token)).body.ticket;
  const doc = new Y.Doc();
  const wsBase = sync.replace(/^http/, 'ws');
  const ws = new WebSocket(`${wsBase}/ws/${B}/content?ticket=${encodeURIComponent(t)}`);
  ws.binaryType = 'arraybuffer';
  ws.on('message', (d) => {
    const dec = decoding.createDecoder(new Uint8Array(d));
    if (decoding.readVarUint(dec) !== 0) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.readSyncMessage(dec, enc, doc, 'remote');
    if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
  });
  await new Promise((res, rej) => {
    ws.once('open', () => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      syncProtocol.writeSyncStep1(enc, doc);
      ws.send(encoding.toUint8Array(enc));
      res();
    });
    ws.once('error', rej);
    ws.once('unexpected-response', (_q, r) => rej(new Error(`HTTP ${r.statusCode}`)));
  });
  return { doc, ws };
}
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};
const viewer = await crdt(s.viewer_token);
ok('ws: viewer sees REST-created object', await until(() => viewer.doc.getMap('objects').has(oid)));
const late = await call('POST', `/api/boards/${B}/objects`, s.editor_token, {
  ...sticky,
  text: 'live',
});
ok(
  'ws: viewer sees a later REST write live',
  await until(() => viewer.doc.getMap('objects').has(late.body.id)),
);
// a viewer's forged write must not reach the server
viewer.doc.getMap('objects').set('forged', new Y.Map());
await new Promise((r) => setTimeout(r, 600));
ok(
  'ws: viewer forged write is dropped',
  !(await call('GET', `/api/boards/${B}/objects`, s.owner_token)).body.objects.some(
    (o) => o.id === 'forged',
  ),
);
viewer.ws.close();

// 6. AI job end to end (needs the worker)
if (skipAi) console.log('skip AI (--no-ai)');
else {
  for (const t of [
    'login page reset',
    'login two factor',
    'deploy server railway',
    'server deploy slow',
  ]) {
    await call('POST', `/api/boards/${B}/objects`, s.editor_token, { ...sticky, text: t });
  }
  ok(
    'viewer cannot run AI',
    (await call('POST', `/api/boards/${B}/ai/cluster`, s.viewer_token, {})).status === 403,
  );
  const job = await call('POST', `/api/boards/${B}/ai/cluster`, s.editor_token, {});
  ok('AI job accepted', job.status === 202, String(job.status));
  let last;
  const done = await until(async () => {
    last = (await call('GET', `/api/ai/jobs/${job.body.id}`, s.viewer_token)).body;
    return last.status === 'done' || last.status === 'failed';
  }, 60000);
  ok('AI job finishes', done && last.status === 'done', JSON.stringify(last));
  const frames = (await call('GET', `/api/boards/${B}/objects`, s.owner_token)).body.objects.filter(
    (o) => o.type === 'frame',
  );
  ok('AI created cluster frames', frames.length >= 2, `${frames.length}`);
}

console.log(`\nAll ${n} checks passed against ${api}`);
