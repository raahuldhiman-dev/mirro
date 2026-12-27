import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import * as Y from 'yjs';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DocManager } from './docs.js';
import { PgStore } from './store.js';

// Runs only when DATABASE_URL points at a Postgres that already has migrations applied.
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

d('PgStore (real Postgres)', () => {
  let pool: pg.Pool;
  let boardId: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    const u = await pool.query(
      "INSERT INTO users(email,password_hash,name) VALUES ($1,'x','t') RETURNING id",
      [`t-${randomUUID()}@test.local`],
    );
    const w = await pool.query(
      'INSERT INTO workspaces(name,owner_id) VALUES ($1,$2) RETURNING id',
      ['ws', u.rows[0].id],
    );
    const b = await pool.query(
      'INSERT INTO boards(workspace_id,title,is_eval) VALUES ($1,$2,true) RETURNING id',
      [w.rows[0].id, 'pg-test'],
    );
    boardId = b.rows[0].id;
  });

  afterAll(async () => {
    await pool?.query('DELETE FROM boards WHERE id=$1', [boardId]);
    await pool?.end();
  });

  it('persists, compacts and recovers state across a restart', async () => {
    const a = new DocManager(new PgStore(pool), { compactAfterUpdates: 5 });
    const e = await a.get(boardId, 'content');
    for (let i = 0; i < 12; i++) e.doc.getMap('objects').set(`o${i}`, i);
    await a.flush();

    const snaps = await pool.query('SELECT up_to_update_id FROM doc_snapshots WHERE board_id=$1', [
      boardId,
    ]);
    const ups = await pool.query('SELECT count(*)::int AS n FROM doc_updates WHERE board_id=$1', [
      boardId,
    ]);
    expect(snaps.rowCount).toBe(1);
    expect(ups.rows[0].n).toBeLessThan(5);

    const b = new DocManager(new PgStore(pool));
    const e2 = await b.get(boardId, 'content');
    expect(e2.doc.getMap('objects').toJSON()).toEqual(e.doc.getMap('objects').toJSON());
  });

  it('shared compaction keeps an update the compacting instance never saw', async () => {
    const store = new PgStore(pool);
    const edit = (key: string) => {
      const doc = new Y.Doc();
      doc.getMap('objects').set(key, 1);
      return Y.encodeStateAsUpdate(doc);
    };
    await pool.query('DELETE FROM doc_updates WHERE board_id=$1', [boardId]);
    await pool.query('DELETE FROM doc_snapshots WHERE board_id=$1', [boardId]);
    await store.appendUpdate(boardId, 'content', edit('seen'));
    await store.appendUpdate(boardId, 'content', edit('unseen'));
    await store.compactShared(boardId, 'content', edit('seen'));
    await store.appendUpdate(boardId, 'content', edit('later'));
    await store.compactShared(boardId, 'content', edit('seen'));
    await store.appendUpdate(boardId, 'content', edit('tail'));

    const loaded = await store.load(boardId, 'content');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, loaded.snapshot!);
    for (const u of loaded.updates) Y.applyUpdate(doc, u);
    expect([...doc.getMap('objects').keys()].sort()).toEqual(['later', 'seen', 'tail', 'unseen']);
    expect(loaded.updates).toHaveLength(1);
  });

  it('migration file is the one the schema came from', () => {
    expect(readFileSync('db/migrations/001_init.sql', 'utf8')).toContain('doc_snapshots');
  });
});
