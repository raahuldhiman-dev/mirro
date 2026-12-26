import pg from 'pg';
import { buildApp } from './app.js';
import { MemoryJobStore, PgJobStore } from '@mirro/shared';
import { MemoryRepo, PgRepo, type Repo } from './repo.js';

const need = (name: string, min: number) => {
  const v = process.env[name] ?? '';
  if (v.length < min) throw new Error(`${name} must be set (min ${min} chars)`);
  return v;
};

const jwtSecret = need('JWT_SECRET', 32);
const internalSecret = need('INTERNAL_SECRET', 16);
const syncUrl = process.env.SYNC_URL ?? `http://localhost:${process.env.SYNC_PORT ?? 4001}`;

let repo: Repo;
let pool: pg.Pool | undefined;
if (process.env.DATABASE_URL) {
  // Keep connections open: reopening one (TCP + TLS + auth) after a quiet spell added about half a
  // second to the next request. The error handler drops a connection the server closed on us.
  pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 0,
    keepAlive: true,
  });
  pool.on('error', (e) => console.error('database connection dropped', e.message));
  repo = new PgRepo(pool);
} else if (process.env.NODE_ENV === 'production') {
  throw new Error('DATABASE_URL is required in production');
} else {
  console.warn('DATABASE_URL not set: api using in-memory repo');
  repo = new MemoryRepo();
}

const app = buildApp({
  repo,
  jobs: pool ? new PgJobStore(pool) : new MemoryJobStore(),
  jwtSecret,
  internalSecret,
  syncUrl,
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  evalEnabled: process.env.EVAL_ENABLED === 'true',
  secureCookies: process.env.NODE_ENV === 'production',
});

const port = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);
await app.listen({ port, host: '0.0.0.0' });
console.log(
  `api listening on :${port} (eval hooks ${process.env.EVAL_ENABLED === 'true' ? 'ON' : 'off'})`,
);

async function shutdown() {
  await app.close();
  await pool?.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
