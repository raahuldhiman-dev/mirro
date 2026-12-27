import pg from 'pg';
import { DocManager } from './docs.js';
import { MemoryStore, PgStore, type Store } from './store.js';
import { createSyncServer } from './server.js';
import { ticketAuthenticator } from './auth.js';
import { PgNotifier } from './notify.js';
import { RedisBus } from './bus.js';

const internalSecret = process.env.INTERNAL_SECRET ?? '';
if (internalSecret.length < 16) throw new Error('INTERNAL_SECRET must be at least 16 chars');
const jwtSecret = process.env.JWT_SECRET ?? '';
if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 chars');

// Without DATABASE_URL the server runs on an in-memory store: handy for local manual testing,
// but nothing survives a restart. Refuse that in production.
let store: Store;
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
  store = new PgStore(pool);
} else if (process.env.NODE_ENV === 'production') {
  throw new Error('DATABASE_URL is required in production');
} else {
  console.warn('DATABASE_URL not set: using in-memory store (data is lost on restart)');
  store = new MemoryStore();
}

// a board stays in memory for 30 minutes after the last person leaves, so reopening it is instant
// REDIS_URL lets several sync instances serve the same boards
const bus = process.env.REDIS_URL ? new RedisBus(process.env.REDIS_URL) : undefined;
if (bus) console.log('sharing boards between instances through Redis');
const docs = new DocManager(store, { idleMs: 30 * 60_000, bus });
docs.startSweeper();

const { server } = createSyncServer({
  docs,
  internalSecret,
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  authenticate: ticketAuthenticator(jwtSecret),
  notifier: pool ? new PgNotifier(pool) : undefined,
});

const port = Number(process.env.PORT ?? process.env.SYNC_PORT ?? 4001);
server.listen(port, () => console.log(`sync listening on :${port}`));

async function shutdown() {
  console.log('shutting down: flushing docs');
  server.close();
  await docs.shutdown();
  await pool?.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
