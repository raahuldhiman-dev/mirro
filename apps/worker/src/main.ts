import http from 'node:http';
import pg from 'pg';
import { PgJobStore } from '@mirro/shared';
import { buildChain } from './providers.js';
import { Worker, httpSyncClient } from './runner.js';

const need = (name: string, min = 1) => {
  const v = process.env[name] ?? '';
  if (v.length < min) throw new Error(`${name} must be set`);
  return v;
};

const pool = new pg.Pool({ connectionString: need('DATABASE_URL'), max: 4 });
const chain = buildChain();
const worker = new Worker(
  {
    store: new PgJobStore(pool),
    sync: httpSyncClient(
      process.env.SYNC_URL ?? `http://localhost:${process.env.SYNC_PORT ?? 4001}`,
      need('INTERNAL_SECRET', 16),
    ),
    chain,
    log: (m, e) => console.log(m, e ?? ''),
  },
  Number(process.env.POLL_MS ?? 1000),
);
worker.start();

const port = Number(process.env.PORT ?? process.env.WORKER_PORT ?? 4002);
const server = http
  .createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'worker', providers: chain.map((p) => p.name) }));
      return;
    }
    res.writeHead(404).end();
  })
  .listen(port, () =>
    console.log(`worker listening on :${port}, providers: ${chain.map((p) => p.name).join(' > ')}`),
  );

async function shutdown() {
  server.close();
  await worker.stop();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
