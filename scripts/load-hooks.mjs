// Load/contract smoke for the eval hooks. Works against local or the LIVE url:
//   node scripts/load-hooks.mjs https://api.example.com [writers=50] [opsEach=5]
// Creates a session, has N writers POST+PATCH concurrently, then checks nothing was lost.
const base = (process.argv[2] ?? 'http://localhost:4000').replace(/\/$/, '');
const writers = Number(process.argv[3] ?? 50);
const opsEach = Number(process.argv[4] ?? 5);

const j = async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) });
const call = (method, path, token, body) =>
  fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(j);

const fail = (m) => {
  console.error('FAIL:', m);
  process.exit(1);
};

const t0 = Date.now();
const s = await fetch(`${base}/api/eval/session`, { method: 'POST' }).then(j);
if (s.status !== 200) fail(`eval/session -> ${s.status}`);
const { board_id: b, owner_token, editor_token, viewer_token } = s.body;

let created = 0;
const ids = [];
await Promise.all(
  Array.from({ length: writers }, async (_, w) => {
    const tok = w % 2 ? owner_token : editor_token;
    for (let i = 0; i < opsEach; i++) {
      const r = await call('POST', `/api/boards/${b}/objects`, tok, {
        type: 'sticky',
        x: w,
        y: i,
        w: 100,
        h: 80,
        text: `w${w}-${i}`,
      });
      if (r.status !== 201) fail(`POST -> ${r.status} ${JSON.stringify(r.body)}`);
      created++;
      ids.push(r.body.id);
      const p = await call('PATCH', `/api/boards/${b}/objects/${r.body.id}`, tok, { x: w + 1000 });
      if (p.status !== 200) fail(`PATCH -> ${p.status}`);
    }
  }),
);

const list = await call('GET', `/api/boards/${b}/objects`, viewer_token);
const objs = list.body.objects ?? [];
if (objs.length !== created) fail(`expected ${created} objects, got ${objs.length}`);
if (new Set(objs.map((o) => o.id)).size !== created) fail('duplicate ids');
if (objs.some((o) => o.x < 1000)) fail('a PATCH was lost');
const viewerWrite = await call('POST', `/api/boards/${b}/objects`, viewer_token, {
  type: 'rect',
  x: 0,
  y: 0,
});
if (viewerWrite.status !== 403) fail(`viewer write -> ${viewerWrite.status}, wanted 403`);

console.log(
  `OK ${created} creates + ${created} patches by ${writers} writers in ${Date.now() - t0} ms; all present, viewer blocked`,
);
